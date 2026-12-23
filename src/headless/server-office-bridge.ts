import { ApiError } from './contract.js';
import { invokeServerPluginRoute } from '../plugin-routes.js';

export const BROWSER_OFFICE_OPERATIONS: Record<string, true> = { 'office.probe': true, 'office.parse': true };

const MAX_OFFICE_BYTES = 4 * 1024 * 1024;
const MAX_OFFICE_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_OFFICE_DATA_CHARS = Math.ceil(MAX_OFFICE_BYTES / 3) * 4 + 4096;

/** Source-compatible Office plugin probe; a missing plugin is a normal false result. */
export async function probeOfficeServerPlugin(): Promise<{ ok: boolean }> {
    try {
        const response = await invokeServerPluginRoute('office', 'POST', '/probe');
        return { ok: !!response && response.status >= 200 && response.status < 300 };
    } catch {
        return { ok: false };
    }
}

/** Source-compatible Office plugin parse. The plugin receives a bounded base64 data URL. */
export async function parseOfficeServerPlugin(data: unknown): Promise<{ ok: boolean; text?: string }> {
    if (typeof data !== 'string' || data.length > MAX_OFFICE_DATA_CHARS) {
        throw new ApiError(400, 'validation', 'office.parse requires bounded base64 document data up to 4 MiB.');
    }
    let payload = data;
    if (data.startsWith('data:')) {
        const comma = data.indexOf(',');
        const metadata = comma < 0 ? '' : data.slice(5, comma);
        if (comma < 0 || !/(?:^|;)base64$/i.test(metadata)) throw new ApiError(400, 'validation', 'office.parse requires a base64 data URL.');
        payload = data.slice(comma + 1);
    }
    if (payload.length > Math.ceil(MAX_OFFICE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) {
        throw new ApiError(400, 'validation', 'office.parse requires base64 document data up to 4 MiB.');
    }
    const bytes = Buffer.from(payload, 'base64');
    if (bytes.length > MAX_OFFICE_BYTES) throw new ApiError(400, 'validation', 'office.parse requires document data up to 4 MiB.');
    const requestData = data.startsWith('data:') ? data : `data:application/octet-stream;base64,${payload}`;
    const response = await invokeServerPluginRoute('office', 'POST', '/parse', { data: requestData });
    if (!response || response.status < 200 || response.status >= 300) return { ok: false };
    if (Buffer.byteLength(response.body, 'utf8') > MAX_OFFICE_TEXT_BYTES) throw new ApiError(413, 'validation', 'Office plugin response exceeds 4 MiB.');
    return { ok: true, text: response.body };
}
