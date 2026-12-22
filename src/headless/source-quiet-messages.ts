import { z } from 'zod';
import { ApiError } from './contract.js';
import { inspectSourceImage } from './source-image.js';
import { inspectSourceAV } from './source-av.js';

const part = z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string().max(1_048_576) }).strict(),
    z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string(), detail: z.enum(['auto', 'low', 'high']).optional() }).strict() }).strict(),
    z.object({ type: z.literal('video_url'), video_url: z.object({ url: z.string(), detail: z.enum(['auto', 'low', 'high']).optional() }).strict() }).strict(),
    z.object({ type: z.literal('audio_url'), audio_url: z.object({ url: z.string() }).strict() }).strict(),
]);
const messages = z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.union([z.string().max(1_048_576), z.array(part).max(512)]),
    name: z.string().max(200).optional(),
}).passthrough()).max(10000);
const forbidden = ['tool_calls', 'function_call', 'tool_call_id', 'images', 'audio', 'image_url', 'audio_url', 'input_audio', 'video_url', 'file'];

/** Source prompt events admit bounded inline media, not tools or arbitrary URLs. */
export function validateSourceQuietMessages(value: unknown) {
    if (Buffer.byteLength(JSON.stringify(value) ?? '') > 32 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source quiet messages exceed 32 MiB.');
    const parsed = messages.safeParse(value);
    if (!parsed.success || parsed.data.some(row => forbidden.some(key => Object.hasOwn(row, key)))) throw new ApiError(400, 'validation', 'Source quiet messages require bounded text or inline media data parts without tool inputs.');
    let images = 0, av = 0, avBytes = 0, textBytes = 0;
    for (const row of parsed.data) {
        if (typeof row.content === 'string') textBytes += Buffer.byteLength(row.content);
        if (!Array.isArray(row.content)) continue;
        for (const item of row.content) {
            if (item.type === 'text') textBytes += Buffer.byteLength(item.text);
            if (item.type === 'image_url') {
                if (++images > 128) throw new ApiError(413, 'validation', 'Source quiet messages exceed 128 images.');
                inspectSourceImage(item.image_url.url);
            } else if (item.type === 'audio_url' || item.type === 'video_url') {
                const kind = item.type === 'audio_url' ? 'audio' : 'video';
                const url = item.type === 'audio_url' ? item.audio_url.url : item.video_url.url;
                if (++av > 128 || (avBytes += url.length) > 24 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source audio/video parts exceed their count or encoded byte budget.');
                inspectSourceAV(url, kind);
            }
        }
    }
    if (textBytes > 6 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source quiet text exceeds 6 MiB.');
    return parsed.data;
}
