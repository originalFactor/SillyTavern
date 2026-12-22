import { ApiError } from './contract.js';
import { inspectSourceImage } from './source-image.js';
import { wireError } from './provider-wire.js';
import { writeSourceMedia } from './tavern-helper-files.js';
import type { HeadlessSession } from './session.js';

const IMAGE_MODELS: Readonly<Record<string, true>> = {
    'gemini-2.0-flash-exp': true,
    'gemini-2.0-flash-exp-image-generation': true,
    'gemini-2.0-flash-preview-image-generation': true,
    'gemini-2.5-flash-image-preview': true,
    'gemini-2.5-flash-image': true,
    'gemini-3-pro-image': true,
    'gemini-3.1-flash-image': true,
};

// One raster is bounded by inspectSourceImage (4 MiB/16 MP). An image event
// may exceed the text-only event limit; transport and aggregate output stay bounded.
export const GOOGLE_IMAGE_EVENT_LIMIT = 8_388_608;
const MAX_IMAGES = 128;
type ImageGenerationConfig = { responseModalities: string[]; imageConfig?: { imageSize?: unknown; aspectRatio?: unknown } };
export type GeneratedImageAttachment = { url: string; type: 'image'; source: 'api' };
type ImageMessage = { extra?: Record<string, unknown>; swipe_id?: number; swipe_info?: Array<{ extra?: Record<string, unknown> }> };

/** Source enables image output only for the exact supported model names. */
export function googleImageGeneration(body: Record<string, unknown>): ImageGenerationConfig | undefined {
    if (!body.request_images || typeof body.model !== 'string' || !Object.hasOwn(IMAGE_MODELS, body.model)) return undefined;
    const config: ImageGenerationConfig = { responseModalities: ['text', 'image'] };
    const imageSize = body.request_image_resolution;
    const aspectRatio = body.request_image_aspect_ratio;
    if (imageSize || aspectRatio) {
        config.imageConfig = {};
        if (imageSize && /^gemini-3/.test(body.model)) config.imageConfig.imageSize = imageSize;
        if (aspectRatio) config.imageConfig.aspectRatio = aspectRatio;
    }
    return config;
}

/** Reject malformed provider images as uncertain outcomes, never user validation errors. */
export function inspectGeneratedImage(url: unknown): string {
    if (typeof url !== 'string') wireError('returned malformed generated image data');
    try { inspectSourceImage(url); }
    catch { wireError('returned an invalid or oversized generated raster image'); }
    return url;
}

/** undefined is not an image part; null is a source-hidden thought image. */
export function googleImagePart(part: Record<string, unknown>): string | null | undefined {
    if (part.inlineData === undefined && part.inline_data === undefined) return undefined;
    if (part.thought !== undefined && typeof part.thought !== 'boolean') wireError('returned an invalid Google thought flag');
    if (part.thought) return null;
    if (part.inlineData !== undefined && part.inline_data !== undefined) wireError('returned ambiguous Google image data');
    const image = part.inlineData ?? part.inline_data;
    if (!image || typeof image !== 'object' || Array.isArray(image) || !('mimeType' in image) || typeof image.mimeType !== 'string' || !('data' in image) || typeof image.data !== 'string'
        || part.text !== undefined || part.functionCall !== undefined) wireError('returned malformed Google image data');
    // Bound before constructing another string or decoding base64.
    if (image.mimeType.length > 64 || image.data.length > Math.ceil(4 * 1024 * 1024 / 3) * 4) wireError('returned oversized Google image data');
    return inspectGeneratedImage(`data:${image.mimeType};base64,${image.data}`);
}

/** Shared reducer output accounting also includes the encoded image bytes. */
export function generatedImageUrls(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > MAX_IMAGES) wireError('returned malformed or excessive generated images');
    return value.map((image: unknown) => {
        if (!image || typeof image !== 'object' || !('type' in image) || image.type !== 'image_url' || !('image_url' in image) || !image.image_url || typeof image.image_url !== 'object' || !('url' in image.image_url)) wireError('returned malformed generated images');
        return inspectGeneratedImage(image.image_url.url);
    });
}

/** Store source API attachments only at successful transcript publication. */
export function persistGeneratedImages(session: HeadlessSession, images: readonly string[] | undefined, name: string, requestId: string, assertActive: () => void): GeneratedImageAttachment[] {
    if (!images?.length) return [];
    const result: GeneratedImageAttachment[] = [];
    for (const [index, url] of [...new Set(images)].entries()) {
        assertActive();
        const validated = inspectGeneratedImage(url);
        const separator = validated.indexOf(';base64,');
        const format = validated.slice(11, separator).toLowerCase();
        const stored = writeSourceMedia(session, { dataBase64: validated.slice(separator + 8), format, subFolder: name, fileName: `inline_image_${requestId}_${index}` }, assertActive);
        result.push({ url: stored, type: 'image', source: 'api' });
    }
    return result;
}

/** Source appends API images without putting image markup in the message string. */
export function attachGeneratedImages(message: ImageMessage, media: readonly GeneratedImageAttachment[]): void {
    if (!media.length) return;
    message.extra ??= {};
    message.extra.media = [...(Array.isArray(message.extra.media) ? message.extra.media : []), ...media];
    message.extra.inline_image = true;
    const selected = message.swipe_id ?? 0;
    if (message.swipe_info?.[selected]) message.swipe_info[selected].extra = { ...message.extra };
}

/** Publication/cancellation checks belong to the admitted worker, not media storage. */
export function assertGeneratedImagePublication(stopped: boolean): void {
    if (stopped) throw new ApiError(409, 'conflict', 'Generation stopped before image publication.');
}
