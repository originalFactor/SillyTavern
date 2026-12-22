import { ApiError } from './contract.js';
import { inspectSourceImage, type SourceImage } from './source-image.js';
import { inspectSourceAV, type SourceAV } from './source-av.js';

type ImagePart = { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };
type ImageMapper = (image: SourceImage, part: ImagePart) => Record<string, any>;
type AudioPart = { type: 'audio_url'; audio_url: { url: string } };
type VideoPart = { type: 'video_url'; video_url: { url: string; detail?: 'auto' | 'low' | 'high' } };
export type ProviderMediaMappers = {
    audio?: (media: SourceAV, part: AudioPart) => Record<string, unknown>;
    video?: (media: SourceAV, part: VideoPart) => Record<string, unknown>;
};

/** Google consumes explicit audio/video parts, never the raster-image decoder. */
export function providerGoogleMediaMappers(model: string): ProviderMediaMappers {
    const inline = (media: SourceAV, detail?: string) => ({
        inlineData: { mimeType: media.mimeType, data: media.base64 },
        ...(/gemini-3/.test(model) && (detail === 'low' || detail === 'high') ? { mediaResolution: { level: `media_resolution_${detail}` } } : {}),
    });
    return { audio: media => inline(media), video: (media, part) => inline(media, part.video_url.detail) };
}

/** Source embedOpenRouterMedia maps only MP3/WAV, with no mislabeled fallback. */
export function providerOpenAIMediaMappers(source: 'openai' | 'custom' | 'openrouter'): ProviderMediaMappers {
    return {
        audio(media) {
            const format = media.mimeType === 'audio/mpeg' ? 'mp3' : media.mimeType === 'audio/wav' ? 'wav' : undefined;
            if (!format) throw new ApiError(422, 'unsupported', 'This provider accepts only MP3 or WAV audio input. No provider request was sent.');
            return { type: 'input_audio', input_audio: { data: media.base64, format } };
        },
        ...(source === 'openrouter' ? { video: (_media: SourceAV, part: VideoPart) => ({ type: 'video_url', video_url: { ...part.video_url } }) } : {}),
    };
}

function unsupportedMedia(): never { throw new ApiError(422, 'unsupported', 'This provider adapter does not support this audio/video input. No provider request was sent.'); }

/** Strict inline media only; AV requires an explicit adapter capability mapper. */
export function providerParts(value: unknown, imageMapper?: ImageMapper, mediaMappers: ProviderMediaMappers = {}): Record<string, any>[] {
    if (value == null || typeof value === 'string') return [{ type: 'text', text: value ?? '' }];
    if (!Array.isArray(value)) throw new ApiError(422, 'validation', 'Invalid provider message content. No provider request was sent.');
    return value.map(part => {
        if (part && typeof part === 'object' && !Array.isArray(part)) {
            if (part.type === 'text' && typeof part.text === 'string' && Object.keys(part).every(key => key === 'type' || key === 'text')) return { type: 'text', text: part.text };
            const entry = part.image_url;
            if (part.type === 'image_url' && Object.keys(part).every(key => key === 'type' || key === 'image_url') && entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.url === 'string' && Object.keys(entry).every(key => key === 'url' || key === 'detail') && (entry.detail === undefined || ['auto', 'low', 'high'].includes(entry.detail))) {
                const image = inspectSourceImage(entry.url);
                return imageMapper ? imageMapper(image, part) : { type: 'image_url', image_url: { url: entry.url, ...(entry.detail === undefined ? {} : { detail: entry.detail }) } };
            }
            if (part.type === 'audio_url' && Object.keys(part).every(key => key === 'type' || key === 'audio_url')) {
                const audio = part.audio_url;
                if (audio && typeof audio === 'object' && !Array.isArray(audio) && typeof audio.url === 'string' && Object.keys(audio).every(key => key === 'url')) {
                    if (!mediaMappers.audio) unsupportedMedia();
                    return mediaMappers.audio(inspectSourceAV(audio.url, 'audio'), part);
                }
            }
            if (part.type === 'video_url' && Object.keys(part).every(key => key === 'type' || key === 'video_url')) {
                const video = part.video_url;
                if (video && typeof video === 'object' && !Array.isArray(video) && typeof video.url === 'string' && Object.keys(video).every(key => key === 'url' || key === 'detail') && (video.detail === undefined || ['auto', 'low', 'high'].includes(video.detail))) {
                    if (!mediaMappers.video) unsupportedMedia();
                    return mediaMappers.video(inspectSourceAV(video.url, 'video'), part);
                }
            }
            if (part.type === 'input_audio' && Object.keys(part).every(key => key === 'type' || key === 'input_audio')) {
                const audio = part.input_audio;
                if (audio && typeof audio === 'object' && !Array.isArray(audio) && typeof audio.data === 'string' && ['mp3', 'wav'].includes(audio.format) && Object.keys(audio).every(key => key === 'data' || key === 'format')) {
                    if (!mediaMappers.audio) unsupportedMedia();
                    const url = `data:${audio.format === 'mp3' ? 'audio/mpeg' : 'audio/wav'};base64,${audio.data}`;
                    return mediaMappers.audio(inspectSourceAV(url, 'audio'), { type: 'audio_url', audio_url: { url } });
                }
            }
        }
        throw new ApiError(422, 'validation', 'Invalid provider content part. Expected text or supported bounded inline media. No provider request was sent.');
    });
}

export function providerMessageParts(message: Record<string, any>, imageMapper: ImageMapper, userName = 'User', charName = 'Character', groupNames: string[] = [], mediaMappers: ProviderMediaMappers = {}): Record<string, any>[] {
    const name = message.name === 'example_user' ? userName : message.name === 'example_assistant' ? charName : message.name;
    const converted = providerParts(message.content, imageMapper, mediaMappers);
    const parts = converted.every(part => part.type === 'text') ? [{ type: 'text', text: converted.map(part => part.text).join('') }] : converted;
    return parts.map(part => {
        if (part.type !== 'text' || !name || part.text.startsWith(`${name}: `) || message.name === 'example_assistant' && groupNames.some(group => part.text.startsWith(`${group}: `))) return part;
        return { type: 'text', text: `${name}: ${part.text}` };
    });
}

export function providerText(value: unknown): string {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.every(part => part?.type === 'text' && typeof part.text === 'string')) return value.map(part => part.text).join('');
    throw new ApiError(422, 'unsupported', 'This provider adapter accepts text input only. No provider request was sent.');
}
export function providerArguments(value: unknown): Record<string, unknown> {
    let parsed = value;
    if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch { throw new ApiError(422, 'validation', 'Stored provider tool arguments are invalid JSON. No provider request was sent.'); }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(422, 'validation', 'Stored provider tool arguments must be a JSON object. No provider request was sent.');
    return parsed as Record<string, unknown>;
}
export function providerMessageText(message: Record<string, any>, userName = 'User', charName = 'Character'): string {
    const text = providerText(message.content);
    const name = message.name === 'example_user' ? userName : message.name === 'example_assistant' ? charName : message.name;
    return name && !text.startsWith(`${name}: `) ? `${name}: ${text}` : text;
}
