import { ApiError } from './contract.js';
import { formatBytes } from '../util.js';

/** Source getChatInfo projection over a strict, already bounded byte snapshot. */
export function readSourceChatBrief(snapshot: { bytes: Buffer; modifiedAt: number }, chatId: string, fileName: string, fragments?: readonly string[]) {
    const { bytes, modifiedAt } = snapshot;
    // Source searches the file ID independently, or all message bodies together.
    // Never combine a partial file-name match with a partial body match.
    const remaining = fragments?.length && !fragments.every(part => chatId.toLowerCase().includes(part))
        ? new Set(fragments) : undefined;
    let lines: string[], last: Record<string, unknown> | undefined;
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        lines = text ? text.split(/\r\n|\r|\n/) : [];
        if (lines.at(-1) === '') lines.pop();
        if (lines.length > 10001) throw new ApiError(413, 'validation', 'Chat snapshot exceeds 10000 messages.');
        for (let index = 0; index < lines.length; index++) {
            if (!lines[index].trim()) continue;
            const row = JSON.parse(lines[index]);
            if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('Invalid row');
            if (index > 0 && remaining?.size && row.mes) {
                const text = String(row.mes).toLowerCase();
                for (const part of remaining) if (text.includes(part)) remaining.delete(part);
            }
            if (index === lines.length - 1) last = row;
        }
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Chat snapshot contains invalid UTF-8 or JSONL rows.');
    }
    const summary: Record<string, unknown> = {
        match: false, file_id: chatId, file_name: fileName, file_size: formatBytes(bytes.length),
        chat_items: 0, mes: '[The chat is empty]', last_mes: modifiedAt,
    };
    if (lines.at(-1)) {
        summary.match = true;
        if (last && (last.name || last.character_name || last.chat_metadata)) {
            summary.chat_items = lines.length - 1;
            summary.mes = last.mes || '[The message is empty]';
            summary.last_mes = last.send_date || new Date(Math.round(modifiedAt)).toISOString();
        } else {
            summary.chat_items = Math.max(lines.length - 2, 0);
            summary.mes = '[The message is empty]';
        }
    }
    if (fragments) summary.match = !remaining?.size;
    return summary;
}
