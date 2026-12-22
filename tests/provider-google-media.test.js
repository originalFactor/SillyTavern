import { describe, expect, test } from '@jest/globals';
import { buildGoogleBody, GoogleWireDecoder } from '../dist/src/headless/provider-google.js';
import { silentWav, tinyWebm, dataUrl } from './fixtures/source-av.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
const image = { inlineData: { mimeType: 'image/png', data: png } };
const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } };
const reply = (parts, finishReason = 'STOP') => ({ candidates: [{ index: 0, content: { role: 'model', parts }, ...(finishReason === undefined ? {} : { finishReason }) }] });
const event = packet => `data: ${JSON.stringify(packet)}\n\n`;

function capture() {
    const packets = [];
    return { packets, decoder: new GoogleWireDecoder(packet => packets.push(packet)) };
}

const request = model => ({ model, max_tokens: 128, request_images: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Draw' }] });

describe('source Google generation media codec', () => {
    test.each(['gemini-2.0-flash-preview-image-generation', 'gemini-2.5-flash-image', 'gemini-3-pro-image', 'gemini-3.1-flash-image'])('applies image generation controls and suppresses system/tool extraction for %s', model => {
        const body = request(model), before = structuredClone(body);
        const result = buildGoogleBody({ ...body, tools: [tool] }, { useSystemPrompt: true, enableWebSearch: true });
        expect(result.generationConfig).toMatchObject({ responseModalities: ['text', 'image'], imageConfig: { aspectRatio: '16:9', ...(/^gemini-3/.test(model) ? { imageSize: '2K' } : {}) } });
        if (!/^gemini-3/.test(model)) expect(result.generationConfig.imageConfig).not.toHaveProperty('imageSize');
        expect(result).not.toHaveProperty('systemInstruction');
        expect(result).not.toHaveProperty('tools');
        expect(result.contents).toEqual([{ role: 'user', parts: [{ text: 'Rules\n\nDraw' }] }]);
        expect(body).toEqual(before);
    });

    test.each([{ model: 'gemini-2.5-flash', enabled: true }, { model: 'gemini-3-pro-image', enabled: false }])('retains normal system/tool behavior when image generation is not enabled (%j)', ({ model, enabled }) => {
        const result = buildGoogleBody({ ...request(model), request_images: enabled, tools: [tool] }, { useSystemPrompt: true });
        expect(result.generationConfig).not.toHaveProperty('responseModalities');
        expect(result.generationConfig).not.toHaveProperty('imageConfig');
        expect(result.systemInstruction).toEqual({ parts: [{ text: 'Rules' }] });
        expect(result.tools[0].function_declarations).toEqual([{ name: 'lookup', parameters: tool.function.parameters }]);
    });

    test.each([false, true])('does not reintroduce hosted search under image generation (enabled=%s)', enabled => {
        const result = buildGoogleBody({ ...request('gemini-3-pro-image'), request_images: enabled }, { enableWebSearch: true });
        if (enabled) expect(result).not.toHaveProperty('tools');
        else expect(result.tools).toEqual([{ google_search: {} }]);
    });

    test.each([false, true])('decodes mixed output and ignores thought images without losing order (stream=%s)', stream => {
        const { decoder, packets } = capture();
        const parts = [{ text: 'Before' }, { ...image, thought: true }, { ...image, thoughtSignature: 'image-signature' }, { text: 'After' }];
        if (stream) { decoder.push(event(reply(parts))); decoder.push('', true); }
        else decoder.oneShot(reply(parts));
        expect(packets.flatMap(packet => packet.choices ?? []).map(choice => choice.delta)).toEqual([
            { content: 'Before' },
            { images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] },
            { content: 'After' },
            { reasoning_signature: 'image-signature' },
            {},
        ]);
        expect(packets.at(-1).choices[0].finish_reason).toBe('stop');
    });

    test('accepts image-only completion without manufacturing text', () => {
        const { decoder, packets } = capture();
        decoder.oneShot(reply([image]));
        expect(packets[0].choices[0].delta.images[0].image_url.url).toBe(`data:image/png;base64,${png}`);
        expect(packets.some(packet => packet.choices?.some(choice => Object.hasOwn(choice.delta, 'content')))).toBe(false);
        expect(packets.at(-1).choices[0].finish_reason).toBe('stop');
    });

    test.each([{ mimeType: 'image/jpeg', data: png }, { mimeType: 'image/png', data: 'invalid' }, { mimeType: 'text/plain', data: png }])('rejects malformed or mismatched generated image data (%j)', inlineData => {
        const { decoder } = capture();
        expect(() => decoder.oneShot(reply([{ inlineData }]))).toThrow();
    });

    test('retains prior packets on interruption and rejects output after a terminal marker', () => {
        const partial = capture();
        partial.decoder.push(event({ candidates: [{ index: 0, content: { parts: [{ text: 'Partial' }, image] } }] }));
        expect(() => partial.decoder.push('', true)).toThrow(/finish reason/);
        expect(partial.packets.map(packet => packet.choices[0].delta)).toEqual([{ content: 'Partial' }, { images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }] }]);
        const complete = capture(); complete.decoder.oneShot(reply([image]));
        expect(() => complete.decoder.push(event(reply([image])))).toThrow(/after its finish reason/);
    });

    test('accepts a bounded image event larger than the text-only frame limit', () => {
        const { decoder, packets } = capture();
        const text = 'x'.repeat(1_048_576);
        decoder.push(event(reply([{ text }, image]))); decoder.push('', true);
        expect(packets[0].choices[0].delta.content).toBe(text);
        expect(packets[1].choices[0].delta.images).toHaveLength(1);
    });

    test('rejects oversized Google events before decoding their payload', () => {
        const { decoder } = capture();
        expect(() => decoder.push('data: ' + 'x'.repeat(8_388_608))).toThrow(/size limit/);
    });

    test.each(['gemini-2.5-flash', 'gemini-3-pro'])('maps actual WAV and WebM input bytes in source order for %s', model => {
        const wav = silentWav(), video = tinyWebm;
        const content = [{ type: 'text', text: 'Before' }, { type: 'audio_url', audio_url: { url: dataUrl('audio/wav', wav) } }, { type: 'text', text: 'Between' }, { type: 'video_url', video_url: { url: dataUrl('video/webm', video), detail: 'low' } }];
        const original = structuredClone(content);
        const result = buildGoogleBody({ model, messages: [{ role: 'user', content }] });
        expect(result.contents[0].parts).toEqual([
            { text: 'Before' }, { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }, { text: 'Between' },
            { inlineData: { mimeType: 'video/webm', data: video.toString('base64') }, ...(/^gemini-3/.test(model) ? { mediaResolution: { level: 'media_resolution_low' } } : {}) },
        ]);
        expect(content).toEqual(original);
    });
});
