import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { buildGoogleBody, GoogleWireDecoder } from '../dist/src/headless/provider-google.js';
import { googleImageGeneration, googleImagePart, persistGeneratedImages } from '../dist/src/headless/provider-google-images.js';
import { buildProviderRequest } from '../dist/src/headless/prompt-settings.js';
import { prepareProviderSession, providerMediaModels, ProviderSseDecoder, registerProviderSettingsReady, runSessionCompletion } from '../dist/src/headless/provider.js';
import { cancel, clearGenerations, createGeneration, fail, getGenerationByClient, snapshot } from '../dist/src/headless/generation-store.js';
import { createSession, readChat, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { sourceCompletionText } from '../dist/src/headless/source-response.js';
import { commitMessages } from '../dist/src/headless/runtime.js';
import { readSourceImage } from '../dist/src/headless/source-image.js';
import { setConfigFilePath } from '../dist/src/util.js';

import { checkProviderStatus, invalidateProviderStatus } from '../dist/src/headless/provider-status.js';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
const imageUrl = `data:image/png;base64,${png}`;
const image = (data = png) => ({ inlineData: { mimeType: 'image/png', data } });
const reply = (parts, finishReason = 'STOP') => ({ candidates: [{ index: 0, content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }] });
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const key = 'private-google-image-key';
let root, directories, request, record, server, base, calls, respond;
beforeAll(() => { setConfigFilePath(path.resolve('default/config.yaml')); });
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-google-images-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([name, relative]) => [name, path.join(root, relative)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    request = { user: { directories, profile: { handle: 'image-owner' } }, headers: { authorization: 'private-image-loopback' } };
    record = createGeneration({ handle: 'image-owner', clientRequestId: 'image-case', characterId: 'Aria', chatId: 'Chat', type: 'normal', directories }).record;
    calls = [];
    const app = express(); app.use(express.json());
    app.use((req, res) => { calls.push({ body: req.body, url: req.url }); respond(req, res); });
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
    jest.restoreAllMocks(); invalidateProviderStatus({ directories });
    clearGenerations(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true });
});
async function accepted(stream, extra = {}) {
    writeSettings(directories, { main_api: 'openai', oai_settings: {
        chat_completion_source: 'makersuite', google_model: 'gemini-3-pro-image', reverse_proxy: base, proxy_password: key,
        request_images: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9', use_sysprompt: true, enable_web_search: true, ...extra,
    } });
    return prepareProviderSession(request, { stream, retainResponse: 'one-shot' });
}
function decode() {
    const reduced = new ProviderSseDecoder(record, [key]);
    return { reduced, wire: new GoogleWireDecoder(packet => reduced.acceptPacket(packet)) };
}
const body = (model, extra = {}) => ({ model, request_images: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Draw' }], ...extra });

describe('Gemini active preset image configuration', () => {
    test.each([
        'gemini-2.0-flash-exp', 'gemini-2.0-flash-exp-image-generation', 'gemini-2.0-flash-preview-image-generation',
        'gemini-2.5-flash-image-preview', 'gemini-2.5-flash-image', 'gemini-3-pro-image', 'gemini-3.1-flash-image',
    ])('uses exact source model eligibility and imageSize conditions (%s)', model => {
        const converted = buildGoogleBody(body(model, { tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] }), { useSystemPrompt: true, enableWebSearch: true });
        expect(converted.generationConfig.responseModalities).toEqual(['text', 'image']);
        expect(converted.generationConfig.imageConfig).toEqual({ aspectRatio: '16:9', ...(/^gemini-3/.test(model) ? { imageSize: '2K' } : {}) });
        expect(converted).not.toHaveProperty('systemInstruction'); expect(converted).not.toHaveProperty('tools');
        expect(JSON.stringify(converted.contents)).toContain('Rules');
    });
    test.each([
        ['gemini-3-pro-image-preview', true], ['gemini-2.5-flash', true], ['gemini-3-pro-image', false],
    ])('preserves text-only system/search behavior when model=%s flag=%s', (model, request_images) => {
        const converted = buildGoogleBody(body(model, { request_images }), { useSystemPrompt: true, enableWebSearch: true });
        expect(converted.generationConfig).not.toHaveProperty('responseModalities');
        expect(converted.generationConfig).not.toHaveProperty('imageConfig');
        expect(converted.systemInstruction.parts).toEqual([{ text: 'Rules' }]);
        expect(converted.tools).toEqual([{ google_search: {} }]);
    });
    test('omits empty image configuration and ignores resolution on pre-Gemini-3 models', () => {
        expect(googleImageGeneration(body('gemini-3-pro-image', { request_image_resolution: '', request_image_aspect_ratio: '' }))).toEqual({ responseModalities: ['text', 'image'] });
        expect(googleImageGeneration(body('gemini-2.5-flash-image', { request_image_aspect_ratio: '' }))).toEqual({ responseModalities: ['text', 'image'], imageConfig: {} });
    });
    test.each(['retain', 'disable', 'edit', 'delete', 'invalid'])('final public settings callback has authority over active image controls (%s)', async mode => {
        const session = await accepted(false);
        const prepared = buildProviderRequest(session, [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Draw' }]);
        expect(prepared).toMatchObject({ request_images: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9' });
        const release = registerProviderSettingsReady(record, async settings => {
            if (mode === 'disable') settings.request_images = false;
            if (mode === 'edit') { settings.request_image_resolution = '4K'; settings.request_image_aspect_ratio = '1:1'; }
            if (mode === 'delete') { delete settings.request_images; delete settings.request_image_resolution; delete settings.request_image_aspect_ratio; }
            if (mode === 'invalid') settings.request_images = 'yes';
        });
        respond = (_req, res) => res.json(reply([{ text: 'Done' }]));
        try {
            const work = runSessionCompletion(request, prepared, record, session);
            if (mode === 'invalid') { await expect(work).rejects.toMatchObject({ code: 'validation' }); expect(calls).toEqual([]); return; }
            await work;
        } finally { release(); }
        const config = calls[0].body.generationConfig;
        if (mode === 'disable' || mode === 'delete') { expect(config).not.toHaveProperty('responseModalities'); expect(calls[0].body).toHaveProperty('systemInstruction'); }
        else expect(config.imageConfig).toEqual(mode === 'edit' ? { imageSize: '4K', aspectRatio: '1:1' } : { imageSize: '2K', aspectRatio: '16:9' });
        expect(calls[0].body).not.toHaveProperty('request_images');
    });
    test('admission freezes only explicitly observed identity-bound model modalities without implicit catalog checks', async () => {
        const unobserved = await accepted(false);
        expect(providerMediaModels(unobserved)).toEqual([]); expect(calls).toEqual([]);
        respond = (_req, res) => res.json({ models: [{ name: 'gemini-3-pro-image', architecture: { input_modalities: ['text', 'image', 'audio'] } }] });
        await checkProviderStatus(createSession(request));
        const admitted = await prepareProviderSession(request, { stream: false });
        const expected = [{ id: 'gemini-3-pro-image', architecture: { input_modalities: ['text', 'image', 'audio'] } }];
        expect(providerMediaModels(admitted)).toEqual(expected);
        const admittedAt = Date.now(); jest.spyOn(Date, 'now').mockReturnValue(admittedAt + 300_001);
        expect(providerMediaModels(admitted)).toEqual(expected);
        expect(providerMediaModels(await prepareProviderSession(request, { stream: false }))).toEqual([]);
        const settings = readSettings(directories); settings.oai_settings.proxy_password = 'rotated-key'; settings.oai_settings.google_model = 'changed-model'; writeSettings(directories, settings);
        expect(providerMediaModels(admitted)).toEqual(expected);
        expect(providerMediaModels(await prepareProviderSession(request, { stream: false }))).toEqual([]);
        expect(providerMediaModels(unobserved)).toEqual([]); expect(calls).toHaveLength(1);
    });
});

describe('bounded Gemini generated image decoding', () => {
    test.each([false, true].flatMap(stream => ['mixed', 'text', 'image'].map(kind => [stream, kind])))('preserves visible text/image order and hides thought images (stream=%s, %s)', (stream, kind) => {
        const { wire, reduced } = decode();
        const parts = [{ thought: true, ...image('not-a-visible-image') }, ...(kind !== 'image' ? [{ text: `Before ${key}` }] : []), ...(kind !== 'text' ? [image()] : []), ...(kind !== 'image' ? [{ text: 'After' }] : [])];
        if (stream) { const text = frame(reply(parts)); for (let offset = 0; offset < text.length; offset += 11) wire.push(text.slice(offset, offset + 11)); wire.push('', true); }
        else wire.oneShot(reply(parts));
        expect(reduced.text).toBe(kind === 'image' ? '' : 'Before [redacted]After');
        expect(reduced.generatedImages).toEqual(kind === 'text' ? [] : [imageUrl]);
        expect(reduced.completed).toBe(true); expect(reduced.validatedToolCalls()).toEqual([]);
        expect(JSON.stringify(snapshot(record))).not.toContain(key);
    });
    test('accepts a bounded raster event larger than the text event budget', () => {
        const { wire, reduced } = decode();
        const data = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(900_000)]).toString('base64');
        wire.push(frame(reply([image(data)])), true);
        expect(reduced.generatedImages).toEqual([`data:image/png;base64,${data}`]);
        expect(reduced.completed).toBe(true);
    });
    test.each([
        { inlineData: null }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
        { inlineData: { mimeType: 'image/jpeg', data: png } }, { inlineData: { mimeType: 'image/png', data: 'AA=A' } },
        { inlineData: { mimeType: 'image/png', data: png }, text: 'ambiguous' },
        { inlineData: { mimeType: 'image/png', data: png }, thought: 'yes' },
    ])('rejects malformed image parts without treating them as replayable validation errors (%j)', part => {
        expect(() => decode().wire.oneShot(reply([part]))).toThrow(expect.objectContaining({ code: 'unknown', status: 502 }));
        expect(record.committed).toBe(false);
    });
    test('bounds base64 before decoding, image count, aggregate output and post-finish images', () => {
        expect(() => googleImagePart(image('A'.repeat(Math.ceil(4 * 1024 * 1024 / 3) * 4 + 4)))).toThrow(expect.objectContaining({ code: 'unknown' }));
        const counted = decode();
        expect(() => counted.wire.oneShot(reply(Array.from({ length: 129 }, () => image())))).toThrow(expect.objectContaining({ code: 'unknown' }));
        const aggregate = decode();
        const data = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(3_200_000)]).toString('base64');
        expect(() => aggregate.wire.oneShot(reply([image(data), image(data)]))).toThrow(expect.objectContaining({ code: 'unknown' }));
        const late = decode(); late.wire.oneShot(reply([{ text: 'Done' }]));
        expect(() => late.wire.push(frame(reply([image()])))).toThrow(expect.objectContaining({ code: 'unknown' }));
    });
    test('credential-bearing image data never enters public output or durable observations', () => {
        const reduced = new ProviderSseDecoder(record, ['iVBORw0K']);
        const wire = new GoogleWireDecoder(packet => reduced.acceptPacket(packet));
        expect(() => wire.oneShot(reply([image()]))).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(reduced.generatedImages).toEqual([]); expect(snapshot(record).generatedImages).toEqual([]);
        expect(fs.readFileSync(path.join(directories.root, 'api-v1-generations', `${record.requestId}.json`), 'utf8')).not.toContain(png);
    });
    test('retains interrupted images in the journal but never publishes account media', () => {
        const { wire } = decode(); wire.push(frame(reply([{ text: 'Partial' }, image()], '')));
        expect(() => wire.push('', true)).toThrow(expect.objectContaining({ code: 'unknown' }));
        fail(record, 'unknown', 'Interrupted provider output.');
        clearGenerations();
        const restored = getGenerationByClient('image-case', 'image-owner', directories);
        expect(restored).toMatchObject({ status: 'unknown', committed: false, text: 'Partial', generatedImages: [imageUrl] });
        expect(fs.readdirSync(directories.userImages)).toEqual([]);
    });
    test('does not retain output delivered after cancellation', () => {
        const { wire, reduced } = decode(); cancel(record); wire.oneShot(reply([image()]));
        expect(reduced.generatedImages).toEqual([]); expect(snapshot(record).generatedImages).toEqual([]);
        expect(fs.readdirSync(directories.userImages)).toEqual([]);
    });
});

describe('generated image downstream lifecycle', () => {
    test.each([false, true])('managed dispatch returns text and images once with retained envelope/redaction (stream=%s)', async stream => {
        const session = await accepted(stream);
        const envelope = { ...reply([{ text: `Before ${key}` }, image(), { text: 'After' }]), opaque: { authorization: key, echoed: key } };
        respond = (_req, res) => stream ? res.type('text/event-stream').end(frame(envelope)) : res.json(envelope);
        const result = await runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Draw' }]), record, session);
        expect(result).toMatchObject({ text: 'Before [redacted]After', generatedImages: [imageUrl] });
        expect(calls).toHaveLength(1);
        if (!stream) expect(result.response.opaque).toEqual({ authorization: '[redacted]', echoed: '[redacted]' });
        expect(JSON.stringify(result)).not.toContain(key);
        if (!stream) expect(sourceCompletionText(result.response, 'makersuite', result.text)).toBe('Before [redacted]\n\n\n\nAfter');
    });
    test('Helper image-only result remains an empty string, while successful ordinary replies store source API media', async () => {
        const session = await accepted(false), envelope = reply([image()]);
        respond = (_req, res) => res.json(envelope);
        const result = await runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Draw' }]), record, session);
        expect(result.text).toBe(''); expect(sourceCompletionText(result.response, 'makersuite', result.text)).toBe('');
        expect(snapshot(record).generatedImages).toEqual([imageUrl]);
        const media = persistGeneratedImages(session, [...result.generatedImages, imageUrl], 'Aria', record.requestId, () => {});
        const file = path.join(directories.chats, 'Chat.jsonl'), chat = [{ chat_metadata: {} }];
        commitMessages(file, chat, 'Aria', '', '', 'normal', null, [], { generatedMedia: media });
        const stored = readChat(file).at(-1);
        expect(stored).toMatchObject({ mes: '', extra: { inline_image: true, media: [{ type: 'image', source: 'api' }] } });
        expect(stored.extra.media).toHaveLength(1);
        expect(readSourceImage(session, stored.extra.media[0].url)).toBe(imageUrl);
        expect(stored.mes).not.toContain('data:');
        expect(buildGoogleBody(body('gemini-3-pro-image', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: readSourceImage(session, stored.extra.media[0].url) } }] }] })).contents[0].parts[0].inlineData).toEqual(image().inlineData);
    });
    test('publication checks prevent cancelled image files from being created', async () => {
        const session = await accepted(false);
        expect(() => persistGeneratedImages(session, [imageUrl], 'Aria', record.requestId, () => { throw Error('Cancelled owner'); })).toThrow('Cancelled owner');
        expect(fs.readdirSync(directories.userImages)).toEqual([]);
    });
});
