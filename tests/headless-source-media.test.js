import fs from 'node:fs';
import vm from 'node:vm';
import { sourceImageInliningSupported, sourceAudioInliningSupported, sourceVideoInliningSupported, sourceHistoryHasConsumedMedia } from '../dist/src/headless/source-media.js';

const authority = fs.readFileSync(new URL('../compat-source/upstream/scripts/openai.js', import.meta.url), 'utf8');
const source = authority.match(/export function isImageInliningSupported\(\) \{[\s\S]*?\n\}/)[0].replace('export ', '');
const sources = ['openai', 'azure_openai', 'makersuite', 'vertexai', 'claude', 'cohere', 'xai', 'zai', 'siliconflow', 'deepseek', 'custom', 'cometapi', 'openrouter', 'mistralai', 'aimlapi', 'chutes', 'electronhub', 'pollinations', 'moonshot', 'nanogpt', 'workers_ai', 'fireworks'];
const chat_completion_sources = Object.fromEntries(sources.map(source => [source.toUpperCase(), source]));
function sourceProbe(settings, models = [], mainApi = 'openai') {
    return !!vm.runInNewContext(`${source}\nisImageInliningSupported()`, { main_api: mainApi, oai_settings: settings, model_list: models, chat_completion_sources });
}
const named = [
    ['openai', 'openai_model', 'gpt-4o'], ['azure_openai', 'azure_openai_model', 'gpt-4.1'],
    ['makersuite', 'google_model', 'gemini-2.5-pro'], ['vertexai', 'vertexai_model', 'gemini-3-pro'],
    ['claude', 'claude_model', 'claude-sonnet-4'], ['cohere', 'cohere_model', 'command-a-vision'],
    ['xai', 'xai_model', 'grok-4'], ['zai', 'zai_model', 'glm-5v-turbo'],
    ['siliconflow', 'siliconflow_model', 'Qwen/Qwen3-VL-8B-Instruct'], ['deepseek', 'deepseek_model', 'deepseek-v4-flash-vision-exp'],
];
const catalog = [
    ['openrouter', { architecture: { input_modalities: ['image'] } }], ['mistralai', { capabilities: { vision: true } }],
    ['aimlapi', { features: ['openai/chat-completion.vision'] }], ['chutes', { input_modalities: ['image'] }],
    ['electronhub', { metadata: { vision: true } }], ['pollinations', { input_modalities: ['image'] }],
    ['moonshot', { supports_image_in: true }], ['nanogpt', { capabilities: { vision: true } }],
    ['workers_ai', { properties: [{ property_id: 'vision', value: 'true' }] }], ['fireworks', { supports_image_input: true }],
];

describe('source quiet image consumption probe', () => {
    test.each(named)('%s selects its own model field and retains source vision/non-vision decisions', (source, field, model) => {
        const settings = { media_inlining: true, chat_completion_source: source, [field]: model, custom_model: 'text-only', openai_model: 'text-only', ...{ [field]: model } };
        expect(sourceImageInliningSupported(settings, [])).toBe(true);
        expect(sourceImageInliningSupported(settings, [])).toBe(sourceProbe(settings));
        settings[field] = 'text-only';
        expect(sourceImageInliningSupported(settings, [])).toBe(false);
        expect(sourceImageInliningSupported(settings, [])).toBe(sourceProbe(settings));
    });
    test.each(catalog)('%s requires matching admitted catalog metadata and never infers vision from the name', (source, metadata) => {
        const settings = { media_inlining: true, chat_completion_source: source, [`${source}_model`]: 'selected' };
        for (const [models, supported] of [[[], false], [[{ id: 'other', ...metadata }], false], [[{ id: 'selected' }], false], [[{ id: 'selected', ...metadata }], true]]) {
            expect(sourceImageInliningSupported(settings, models)).toBe(supported);
            expect(sourceImageInliningSupported(settings, models)).toBe(sourceProbe(settings, models));
        }
    });
    test.each(['custom', 'cometapi'])('%s needs the inlining switch but not a model catalog', source => {
        const settings = { media_inlining: true, chat_completion_source: source };
        expect(sourceImageInliningSupported(settings, [])).toBe(true);
        expect(sourceImageInliningSupported(settings, [])).toBe(sourceProbe(settings));
        settings.media_inlining = false;
        expect(sourceImageInliningSupported(settings, [])).toBe(false);
        expect(sourceImageInliningSupported({ ...settings, media_inlining: true }, [], 'textgenerationwebui')).toBe(false);
    });
    test.each(['gpt-4-turbo-preview', 'o1-mini', 'o3-mini'])('preserves the source mini/preview some() condition for %s', model => {
        const settings = { media_inlining: true, chat_completion_source: 'openai', openai_model: model };
        expect(sourceImageInliningSupported(settings, [])).toBe(sourceProbe(settings));
    });
});

describe('source quiet audio/video consumption probes', () => {
    test.each([
        ['audio', sourceAudioInliningSupported, 'custom', {}, [], true],
        ['audio', sourceAudioInliningSupported, 'openai', { openai_model: 'gpt-4o-audio-preview' }, [], true],
        ['audio', sourceAudioInliningSupported, 'openai', { openai_model: 'gpt-4o' }, [], false],
        ['audio', sourceAudioInliningSupported, 'makersuite', { google_model: 'gemini-2.5-pro' }, [], true],
        ['audio', sourceAudioInliningSupported, 'vertexai', { vertexai_model: 'gemini-3-pro' }, [], true],
        ['video', sourceVideoInliningSupported, 'custom', {}, [], false],
        ['video', sourceVideoInliningSupported, 'makersuite', { google_model: 'gemini-2.5-pro' }, [], true],
        ['video', sourceVideoInliningSupported, 'vertexai', { vertexai_model: 'gemma-4' }, [], true],
        ['video', sourceVideoInliningSupported, 'zai', { zai_model: 'glm-4.6v' }, [], true],
        ...['audio', 'video'].flatMap(type => [
            [type, type === 'audio' ? sourceAudioInliningSupported : sourceVideoInliningSupported, 'openrouter', { openrouter_model: 'selected' }, [], false],
            [type, type === 'audio' ? sourceAudioInliningSupported : sourceVideoInliningSupported, 'openrouter', { openrouter_model: 'selected' }, [{ id: 'selected', architecture: { input_modalities: [type] } }], true],
        ]),
    ])('%s probe matches the source for %s on %s', (type, probe, provider, fields, models, expected) => {
        const name = `is${type === 'audio' ? 'Audio' : 'Video'}InliningSupported`;
        const body = authority.match(new RegExp(`export function ${name}\\(\\) \\{[\\s\\S]*?\\n\\}`))[0].replace('export ', '');
        const settings = { media_inlining: true, chat_completion_source: provider, ...fields };
        expect(probe(settings, models)).toBe(expected);
        expect(probe(settings, models)).toBe(!!vm.runInNewContext(`${body}\n${name}()`, { main_api: 'openai', oai_settings: settings, model_list: models, chat_completion_sources }));
        expect(probe({ ...settings, media_inlining: false }, models)).toBe(false);
        expect(probe(settings, models, 'textgenerationwebui')).toBe(false);
    });
});

describe('source quiet selected history media', () => {
    const script = fs.readFileSync(new URL('../compat-source/upstream/script.js', import.meta.url), 'utf8');
    const migration = ['ensureMessageMediaIsArray', 'getMediaDisplay', 'getMediaIndex'].map(name => script.match(new RegExp(`export function ${name}\\(mes\\) \\{[\\s\\S]*?\\n\\}`))[0].replace('export ', '')).join('\n');
    const image = { type: 'image', url: 'private.png' }, video = { type: 'video', url: 'private.mp4' };
    test.each([
        ['list image', { media: [image] }, undefined, true],
        ['missing type', { media: [{ url: 'private.png' }] }, undefined, true],
        ['unknown type', { media: [{ type: 'unknown', url: 'private.bin' }] }, undefined, false],
        ['missing URL', { media: [{ type: 'image' }, null] }, undefined, false],
        ['gallery excludes image', { media: [video, image], media_display: 'gallery', media_index: 0 }, undefined, false],
        ['gallery selects image', { media: [video, image], media_display: 'gallery', media_index: 1 }, undefined, true],
        ['global gallery', { media: [video, image], media_index: 0 }, 'gallery', false],
        ['invalid display falls back to list', { media: [video, image], media_display: 'invalid', media_index: 0 }, 'gallery', true],
        ...[undefined, -1, 20, 'invalid'].map(index => ['invalid index defaults first', { media: [image, video], media_display: 'gallery', media_index: index }, undefined, true]),
        ...[null, 0.5, '01'].map(index => ['non-array property selects nothing', { media: [image, video], media_display: 'gallery', media_index: index }, undefined, false]),
        ['legacy image', { image: 'private.png' }, undefined, true],
        ['legacy swipes select current image', { image_swipes: ['private.png', 'second.png'], image: 'second.png' }, undefined, true],
        ['legacy swipes override list', { media: [video], image_swipes: ['private.png'], media_display: 'list' }, undefined, false],
        ['legacy video', { video: 'private.mp4' }, undefined, false],
        ['legacy audio is not a source media attachment', { audio: { url: 'private.wav' } }, undefined, false],
    ])('%s follows source migration and selection without mutating rows', (_name, extra, display, expected) => {
        const rows = [{ mes: 'Retained text', extra: structuredClone(extra) }], before = structuredClone(rows);
        const sourceRows = structuredClone(rows);
        const result = vm.runInNewContext(`${migration}\nensureMessageMediaIsArray(row); const media = row.extra.media; const selected = getMediaDisplay(row) === 'gallery' ? [media?.[getMediaIndex(row)]] : media; Array.isArray(selected) && selected.some(item => item?.url && ((!item.type || item.type === 'image') || item.type === 'audio'));`, {
            row: sourceRows[0], power_user: { media_display: display }, MEDIA_DISPLAY: { LIST: 'list', GALLERY: 'gallery' }, MEDIA_TYPE: { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio' }, console: { trace() {} },
        });
        const settings = { media_inlining: true, chat_completion_source: 'custom' };
        expect(sourceHistoryHasConsumedMedia(rows, settings, display)).toBe(expected);
        expect(sourceHistoryHasConsumedMedia(rows, settings, display)).toBe(!!result);
        expect(rows).toEqual(before);
        expect(sourceHistoryHasConsumedMedia(rows, { ...settings, media_inlining: false }, display)).toBe(false);
    });
    test('hidden system media is excluded unless enabled tool history includes its row', () => {
        const settings = { media_inlining: true, chat_completion_source: 'custom' };
        const rows = [{ mes: 'Hidden', is_system: true, extra: { media: [image], tool_invocations: [] } }];
        expect(sourceHistoryHasConsumedMedia(rows, settings, undefined)).toBe(false);
        expect(sourceHistoryHasConsumedMedia(rows, { ...settings, function_calling: true }, undefined)).toBe(true);
        expect(sourceHistoryHasConsumedMedia(rows, { ...settings, chat_completion_source: 'openrouter', openrouter_model: 'selected' }, undefined)).toBe(false);
    });
});
