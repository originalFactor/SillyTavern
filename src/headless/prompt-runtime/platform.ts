import { ApiError } from '../contract.js';
import { TokenHandler } from './compat/engine.js';
import { NativePromptManager } from './compat/manager.js';
import { providerModel } from '../provider-connections.js';
import { sourceImageInliningSupported, sourceAudioInliningSupported, sourceVideoInliningSupported } from '../source-media.js';
import { inspectSourceImage, thumbnailSourceImage } from '../source-image.js';
import { inspectSourceAV, type SourceAVKind } from '../source-av.js';

export let oai_settings: Record<string, any> = {}, power_user = {}, extension_prompts = {}, promptManager: any, tokenHandler: any;
export let main_api = 'openai', name1 = 'User', name2 = 'Character';
export let selected_group = null;
export const IGNORE_SYMBOL = Symbol.for('ignore');
export const extension_prompt_types = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
export const extension_prompt_roles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
export const textgen_settings: Record<string, any> = {}, textgen_types = { OPENROUTER: 'openrouter' }, model_list: any[] = [], openRouterModels: any[] = [];
let frame: any;
let reasoningOriginModel = '';
let imageReader: ((url: string, kind?: SourceAVKind) => Promise<string>) | undefined;
export function configurePromptImageReader(reader: typeof imageReader) { imageReader = reader; }
export const HELPER_IMAGE_ARRAY_MARKER = '__IMG_ARRAY_MARKER_';

export function configurePromptRuntime(value: any) {
    frame = value;
    oai_settings = value.oai;
    model_list.splice(0, model_list.length, ...(value.context?.frame.sourceMediaModels ?? []));
    reasoningOriginModel = String(value.reasoningOriginModel ?? providerModel(oai_settings));
    power_user = value.context?.frame.powerUser ?? {};
    extension_prompts = value.context?.frame.extensionPrompts ?? {};
    name1 = value.context?.frame.userName ?? 'User'; name2 = value.context?.frame.characterName ?? 'Character';
    selected_group = value.context?.frame.selectedGroup ?? null;
    main_api = 'openai';
    tokenHandler = new TokenHandler(async () => 0);
    promptManager = new NativePromptManager(oai_settings, tokenHandler);
    return promptManager;
}
export const getChatCompletionModel = () => reasoningOriginModel;
export const substituteParams = (text: any, options: any) => {
    if (!frame.context) throw new ApiError(500, 'internal', 'Macro expansion is unavailable during a token-only audit.');
    const fieldMacros = frame.context.frame.promptFieldMacros;
    if (fieldMacros) options = { ...options, dynamicMacros: { ...fieldMacros, ...options?.dynamicMacros } };
    return frame.context.expand(text ?? '', options);
};
export const substituteParamsExtended = (text: any, macros: any, postProcessFn: any) => substituteParams(text, { dynamicMacros: macros, postProcessFn });
export const getRegexedString = (...args: any[]) => {
    if (!frame.regex) throw new ApiError(500, 'internal', 'Regex evaluation is unavailable during a token-only audit.');
    return frame.regex.apply(...args);
};
export const ToolManager = {
    // Previously completed invocations can be reconstructed as history. New
    // execution still requires the separate authorization lifecycle.
    isToolCallingSupported: () => oai_settings.function_calling === true,
    canPerformToolCalls: () => false,
    registerFunctionToolsOpenAI() { throw new ApiError(422, 'unsupported', 'Native tool authorization is not configured.'); },
};
export const isImageInliningSupported = () => (frame.sourceQuiet === true || frame.sourceImageInlining === true) && sourceImageInliningSupported(oai_settings, model_list, main_api);
export const isVideoInliningSupported = () => (frame.sourceQuiet === true || frame.sourceImageInlining === true) && sourceVideoInliningSupported(oai_settings, model_list, main_api);
export const isAudioInliningSupported = () => (frame.sourceQuiet === true || frame.sourceImageInlining === true) && sourceAudioInliningSupported(oai_settings, model_list, main_api);
export const isReasoningSignatureSupported = () => false;
export const isDataURL = (value: any) => {
    if (typeof value !== 'string' || !value.startsWith('data:')) return false;
    try { inspectSourceImage(value); }
    catch (error) { frame.mediaError = error; throw error; }
    return true;
};
export async function fetch(url: unknown) {
    const target = frame;
    try {
        if (!target.sourceImages || !imageReader || typeof url !== 'string' || url.length > 2048) throw new ApiError(422, 'unsupported', 'Source images require an account-local image file or bounded image data URL.');
        const cache: Map<string, string> = target.images ??= new Map();
        let value = cache.get(url);
        if (value === undefined) { value = await imageReader(url); inspectSourceImage(value); cache.set(url, value); }
        return { ok: true, async blob() { return value!; } };
    } catch (error) { target.mediaError = error; throw error; }
}
export async function getBase64Async(value: string) { inspectSourceImage(value); return value; }
export async function sourceImageDataURL(image: string) {
    return isDataURL(image) ? image : await getBase64Async(await (await fetch(image)).blob());
}
/** Helper arrays bypass the source model probe and single-image compression. */
export async function sourceHelperImageParts(images: readonly string[]) {
    const parts: Array<{ type: 'image_url'; image_url: { url: string; detail: string } }> = [];
    for (const image of images) {
        const url = await sourceImageDataURL(image);
        parts.push({ type: 'image_url', image_url: { url, detail: oai_settings.inline_image_quality || 'low' } });
    }
    return parts;
}
export async function createThumbnail(value: string, width: number | null, height: number | null) {
    const target = frame;
    try { return await thumbnailSourceImage(value, width, height); }
    catch (error) { target.mediaError = error; throw error; }
}
export async function getImageSizeFromDataURL(value: string) { const { width, height } = inspectSourceImage(value); return { width, height }; }
/** Kept separate from image URL detection so video never enters the raster decoder. */
export async function sourceAVDataURL(url: string, kind: SourceAVKind): Promise<string> {
    const target = frame;
    try {
        if (typeof url !== 'string') throw new ApiError(400, 'validation', 'Media URL must be a string.');
        if (!target.sourceImages) throw new ApiError(422, 'unsupported', 'Source audio/video input is unavailable in this prompt path.');
        const cache: Map<string, string> = target.av ??= new Map();
        const key = `${kind}:${url}`;
        let value = cache.get(key);
        if (value === undefined) {
            if (url.startsWith('data:')) value = url;
            else {
                if (!imageReader || url.length > 2048) throw new ApiError(422, 'unsupported', 'Source audio/video requires an account-local media file or bounded data URL.');
                value = await imageReader(url, kind);
            }
            inspectSourceAV(value, kind);
            cache.set(key, value);
        }
        target.avBytes = (target.avBytes ?? 0) + value.length;
        target.avCount = (target.avCount ?? 0) + 1;
        if (target.avCount > 128) throw new ApiError(413, 'validation', 'Source audio/video parts exceed 128 attachments.');
        if (target.avBytes > 24 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source audio/video parts exceed their 24 MiB encoded budget.');
        return value;
    } catch (error) { target.mediaError = error; throw error; }
}
function mediaDuration(value: string, kind: SourceAVKind): number {
    const media = inspectSourceAV(value, kind);
    // Some streaming containers omit duration; retain the source Message's
    // documented conservative token estimate rather than inventing a duration.
    if (media.duration === undefined) throw new ApiError(422, 'validation', 'This streaming media container has no duration metadata.');
    return media.duration;
}
export const getVideoDurationFromDataURL = (value: string) => mediaDuration(value, 'video');
export const getAudioDurationFromDataURL = (value: string) => mediaDuration(value, 'audio');
export const t = (strings: any, ...values: any[]) => strings.reduce((result: any, value: any, index: any) => result + value + (values[index] ?? ''), '');
export const diagnosticConsole = { log() {}, debug() {}, table() {}, warn() { if (frame?.warnings.length < 32) frame.warnings.push('Prompt assembly reported a non-fatal source diagnostic.'); }, error() { diagnosticConsole.warn(); } };
export const toastr = { error: () => diagnosticConsole.warn(), warning: () => diagnosticConsole.warn() };
export const event_types = { CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready' };
export const eventSource = { async emit() {} };
