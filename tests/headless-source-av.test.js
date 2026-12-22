import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { inspectSourceAV, readSourceAV, MAX_SOURCE_AV_BYTES } from '../dist/src/headless/source-av.js';
import { providerParts, providerOpenAIMediaMappers, providerGoogleMediaMappers } from '../dist/src/headless/provider-messages.js';
import { configurePromptRuntime, configurePromptImageReader } from '../dist/src/headless/prompt-runtime/platform.js';
import { Message } from '../dist/src/headless/prompt-runtime/compat/engine.js';
import { dataUrl, silentWav, tinyWebm } from './fixtures/source-av.js';

const roots = [];
const wav = dataUrl('audio/wav', silentWav()), video = dataUrl('video/webm', tinyWebm);
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-source-av-')); roots.push(root);
    const directories = { root, files: path.join(root, 'user', 'files'), userImages: path.join(root, 'user', 'images') };
    fs.mkdirSync(directories.files, { recursive: true }); fs.mkdirSync(directories.userImages, { recursive: true });
    return { directories };
}
afterEach(() => {
    configurePromptImageReader(undefined);
    jest.restoreAllMocks();
    roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

describe('bounded account-local audio/video', () => {
    test('identifies real PCM and VP8 container metadata without altering bytes', () => {
        expect(inspectSourceAV(wav, 'audio')).toMatchObject({ mimeType: 'audio/wav', duration: 0.01, byteLength: silentWav().length, base64: silentWav().toString('base64') });
        expect(inspectSourceAV(video, 'video')).toMatchObject({ mimeType: 'video/webm', byteLength: tinyWebm.length, base64: tinyWebm.toString('base64') });
    });
    test.each([
        ['data:audio/wav;base64,AAAA', 'audio'],
        [dataUrl('audio/mpeg', silentWav()), 'audio'],
        [wav, 'video'], [video, 'audio'],
        [dataUrl('video/mp4', Buffer.from('00000000ftypmp42')), 'video'],
        [wav.slice(0, -1), 'audio'],
        [dataUrl('audio/wav', silentWav().subarray(0, 44)), 'audio'],
    ])('rejects malformed, truncated or mislabeled input %#', (url, kind) => expect(() => inspectSourceAV(url, kind)).toThrow());
    test('rejects a sparse oversized file before reading or encoding bytes', () => {
        const session = fixture(), file = path.join(session.directories.files, 'large.wav');
        fs.writeFileSync(file, ''); fs.truncateSync(file, MAX_SOURCE_AV_BYTES + 1);
        expect(() => readSourceAV(session, '/user/files/large.wav')).toThrow(/byte limit/);
    });
    test('reads only the selected authenticated account and rejects URL traversal and network URLs', () => {
        const first = fixture(), second = fixture();
        fs.writeFileSync(path.join(first.directories.files, 'voice.wav'), silentWav());
        fs.writeFileSync(path.join(second.directories.files, 'voice.wav'), tinyWebm);
        expect(readSourceAV(first, '/user/files/voice.wav')).toBe(wav);
        expect(readSourceAV(second, '/user/files/voice.wav')).toBe(video);
        for (const url of ['https://invalid.example/voice.wav', '/user/files/../voice.wav', '/user/files/%2e%2e/voice.wav', '/user/files/voice.wav?x', '/user/files/CON.wav']) expect(() => readSourceAV(first, url)).toThrow();
    });
    test('detects a file changed during the bounded read', () => {
        const session = fixture(), file = path.join(session.directories.files, 'voice.wav');
        fs.writeFileSync(file, silentWav());
        const realRead = fs.readSync;
        jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
            const count = realRead(...args);
            if (count) fs.appendFileSync(file, Buffer.from([0]));
            return count;
        });
        expect(() => readSourceAV(session, '/user/files/voice.wav')).toThrow(/changed/);
    });
    test('rejects a symbolic-link file without following it where creation is permitted', () => {
        const session = fixture(), target = path.join(session.directories.files, 'voice.wav'), link = path.join(session.directories.files, 'link.wav');
        fs.writeFileSync(target, silentWav());
        try { fs.symlinkSync(target, link, 'file'); } catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return; throw error; }
        expect(() => readSourceAV(session, '/user/files/link.wav')).toThrow(/regular file/);
    });
    test('source Message retains explicit source media parts and local reader errors reject instead of skipping', async () => {
        configurePromptRuntime({ oai: { chat_completion_source: 'makersuite', google_model: 'gemini-3-pro', inline_image_quality: 'high' }, sourceQuiet: true, sourceImages: true, warnings: [] });
        const message = new Message('user', 'Before', 'media');
        await message.addAudio(wav); await message.addVideo(video);
        expect(message.content).toEqual([{ type: 'text', text: 'Before' }, { type: 'audio_url', audio_url: { url: wav } }, { type: 'video_url', video_url: { url: video, detail: 'high' } }]);
        configurePromptImageReader(async () => { throw Error('Local read denied'); });
        await expect(message.addAudio('/user/files/missing.wav')).rejects.toThrow('Local read denied');
    });
    test('adapters opt in explicitly, preserve bytes and reject video in image_url', () => {
        const audio = { type: 'audio_url', audio_url: { url: wav } }, clip = { type: 'video_url', video_url: { url: video, detail: 'high' } };
        expect(() => providerParts([audio])).toThrow(/does not support/);
        expect(providerParts([audio], undefined, providerOpenAIMediaMappers('openai'))).toEqual([{ type: 'input_audio', input_audio: { format: 'wav', data: silentWav().toString('base64') } }]);
        expect(() => providerParts([clip], undefined, providerOpenAIMediaMappers('custom'))).toThrow(/does not support/);
        expect(providerParts([clip], undefined, providerOpenAIMediaMappers('openrouter'))).toEqual([clip]);
        expect(providerParts([clip], undefined, providerGoogleMediaMappers('gemini-3-pro'))).toEqual([{ inlineData: { mimeType: 'video/webm', data: tinyWebm.toString('base64') }, mediaResolution: { level: 'media_resolution_high' } }]);
        expect(() => providerParts([{ type: 'image_url', image_url: { url: video } }], undefined, providerGoogleMediaMappers('gemini-3-pro'))).toThrow();
    });
});
