import { describe, expect, test } from '@jest/globals';
import { validateSourceQuietMessages } from '../dist/src/headless/source-quiet-messages.js';
import { validateSourceRawMessages } from '../dist/src/headless/source-raw-generation.js';
import { silentWav, tinyWebm, dataUrl } from './fixtures/source-av.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
const image = () => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'low' } });
const row = content => ({ role: 'system', content });

describe('bounded source quiet image messages', () => {
    test('preserves image bytes and ordering while raw generation remains text-only', () => {
        const rows = [row([{ type: 'text', text: 'Before' }, image(), { type: 'text', text: 'After' }])];
        expect(validateSourceQuietMessages(rows)).toEqual(rows);
        expect(() => validateSourceRawMessages(rows)).toThrow(/text-only/);
    });
    test('preserves verified audio/video bytes and rejects wrong-kind, network and disguised raster parts', () => {
        const audio = { type: 'audio_url', audio_url: { url: dataUrl('audio/wav', silentWav()) } };
        const video = { type: 'video_url', video_url: { url: dataUrl('video/webm', tinyWebm), detail: 'high' } };
        expect(validateSourceQuietMessages([row([audio, video])])).toEqual([row([audio, video])]);
        for (const part of [
            { type: 'audio_url', audio_url: { url: video.video_url.url } },
            { type: 'video_url', video_url: { url: audio.audio_url.url } },
            { type: 'video_url', video_url: { url: 'https://invalid.example/video.webm' } },
            { type: 'image_url', image_url: { url: video.video_url.url } },
        ]) expect(() => validateSourceQuietMessages([row([part])])).toThrow();
    });
    test.each([
        [row([{ type: 'image_url', image_url: { url: 'https://invalid.example/image.png' } }])],
        [row([{ type: 'image_url', image_url: { url: '/user/files/not-resolved.png' } }])],
        [row([{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${png}` } }])],
        [row([{ ...image(), opaque: true }])],
        [row([{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }])],
        [{ ...row('text'), tool_calls: [] }],
        [{ role: 'tool', content: 'text' }],
    ].map(rows => [rows]))('rejects unadmitted image/media/tool shape (%#)', rows => expect(() => validateSourceQuietMessages(rows)).toThrow());
    test('accepts 128 images and rejects the next without truncation', () => {
        expect(validateSourceQuietMessages([row(Array.from({ length: 128 }, image))])[0].content).toHaveLength(128);
        expect(() => validateSourceQuietMessages([row(Array.from({ length: 129 }, image))])).toThrow(/128 images/);
    });
    test('rejects the aggregate prompt byte limit before dispatch', () => {
        expect(() => validateSourceQuietMessages(Array.from({ length: 7 }, () => row('x'.repeat(1_048_576))))).toThrow(/6 MiB/);
    });
});
