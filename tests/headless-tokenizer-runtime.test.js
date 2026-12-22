import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { describe, expect, jest, test } from '@jest/globals';
import { countWorldInfoTokens, encodeLogitBias } from '../dist/src/headless/tokenizer-runtime.js';
import { serverDirectory } from '../dist/src/server-directory.js';

const assetDirectory = path.join(serverDirectory, 'default/content/tokenizers');
const bias = (model, text, value = 7) => encodeLogitBias({ model, entries: [{ text, value }] });
const mapping = (ids, value = 7) => Object.fromEntries(ids.map(id => [id, value]));

// Generated with the upstream /bias encoder APIs and the canonical packaged assets.
// These literals deliberately do not use the implementation under test as an oracle.
const fixtures = [
    ['gpt-3.5-turbo', [9906, 1917], [57668, 53901, 53050, 11410, 234, 235]],
    ['gpt-4o', [13225, 2375], [177519, 30469, 130321, 235]],
    ['text-davinci-003', [15496, 995], [19526, 254, 25001, 121, 40304, 12520, 234, 235]],
    ['text-davinci-001', [15496, 995], [19526, 254, 25001, 121, 40304, 12520, 234, 235]],
    ['text-davinci-edit-001', [15496, 995], [19526, 254, 25001, 121, 40304, 12520, 234, 235]],
    ['llama', [15043, 3186], [29871, 30919, 31076, 274, 28059, 29871, 31494]],
    ['mistral', [22557, 1526], [28705, 29383, 29530, 28345, 28705, 31057]],
    ['yi', [25102, 1504], [25902, 59260, 59568, 545, 464, 445, 446]],
    ['gemma', [4521, 2134], [87139, 18688, 235248, 243559]],
    ['jamba', [13654, 2620], [63430, 63655, 20699, 62934, 1784, 1703, 1684, 1685]],
    ['llama3', [9906, 1917], [57668, 53901, 53050, 11410, 234, 235]],
    ['qwen2', [9707, 1879], [108386, 51950, 11162, 234, 235]],
    ['deepseek', [19923, 2058], [30594, 57664, 73369, 238]],
    ['nemo', [22177, 4304], [124108, 35858, 119685, 1140, 1141]],
    ['command-r', [28339, 3845], [23972, 11307, 42632, 11254, 242, 243]],
    ['command-a', [28339, 3845], [23972, 11307, 42632, 11254, 242, 243]],
];

describe('offline source-compatible logit bias tokenization', () => {
    test('missing tokenizer assets fail visibly, without another-family fallback, and a later request can recover', async () => {
        const open = fs.open.bind(fs);
        const failure = Object.assign(new Error('Missing qwen2 tokenizer fixture'), { code: 'ENOENT' });
        const spy = jest.spyOn(fs, 'open').mockImplementation((file, ...args) => {
            if (file === path.join(assetDirectory, 'qwen2.json.gz')) return Promise.reject(failure);
            return open(file, ...args);
        });
        try {
            await expect(bias('qwen2', 'Hello world')).rejects.toBe(failure);
        } finally {
            spy.mockRestore();
        }
        await expect(bias('qwen2', 'Hello world')).resolves.toEqual({ 9707: 7, 1879: 7 });
    });

    test.each(fixtures)('%s uses real English and multilingual token IDs', async (model, english, multilingual) => {
        await expect(bias(model, 'Hello world')).resolves.toEqual(mapping(english));
        await expect(bias(model, '你好 café 🌍', -13)).resolves.toEqual(mapping(multilingual, -13));
    });

    test.each([
        ['gpt-4-32k-0613', [9906, 1917]],
        ['gpt-4-turbo', [9906, 1917]],
        ['gpt-3.5-turbo-0301', [9906, 1917]],
        ['gpt-3.5-turbo-instruct-0914', [9906, 1917]],
        ['gpt-4o-mini', [13225, 2375]],
        ['chatgpt-4o-latest', [13225, 2375]],
        ['gpt-4.1-mini', [13225, 2375]],
        ['gpt-4.5-preview', [13225, 2375]],
        ['gpt-5.2', [13225, 2375]],
        ['gpt-6-astra', [13225, 2375]],
        ['o1', [13225, 2375]],
        ['o1-preview-2024-09-12', [13225, 2375]],
        ['o1-mini', [13225, 2375]],
        ['o3-mini', [13225, 2375]],
        ['o3', [13225, 2375]],
        ['o4-mini', [13225, 2375]],
        ['meta/llama-3.3-70b', [9906, 1917]],
        ['meta/llama-2-70b', [15043, 3186]],
        ['mistral-large', [22557, 1526]],
        ['yi-large', [25102, 1504]],
        ['deepseek-r1', [19923, 2058]],
        ['gemini-2.5-pro', [4521, 2134]],
        ['learnlm-2.0', [4521, 2134]],
        ['jamba-large', [13654, 2620]],
        ['qwen2.5', [9707, 1879]],
        ['command-r-plus', [28339, 3845]],
        ['command-a-03-2025', [28339, 3845]],
        ['nemo', [22177, 4304]],
        // The source backend deliberately defaults these names, even frontend gpt2.
        ['gpt2', [9906, 1917]],
        ['unknown-model', [9906, 1917]],
        ['LLAMA', [9906, 1917]],
        ['', [9906, 1917]],
        // Backend ordering recognizes mistral before nemo.
        ['mistral-nemo', [22557, 1526]],
    ])('normalizes backend model %s', async (model, ids) => {
        await expect(bias(model, 'Hello world')).resolves.toEqual(mapping(ids));
    });

    test('Claude never emits bias, including explicit numeric IDs', async () => {
        await expect(encodeLogitBias({ model: 'claude-sonnet-4', entries: [{ text: 'Hello world', value: -100 }, { text: '[123]', value: 100 }] })).resolves.toEqual({});
    });

    test('skips empty text and lets later text or explicit IDs overwrite earlier entries', async () => {
        await expect(encodeLogitBias({ model: 'gpt-4', entries: [
            { text: '', value: 100 },
            { text: 'Hello world', value: -100 },
            { text: '[9906,42,42]', value: 0 },
            { text: 'Hello world', value: 21.5 },
            { text: '[1917]', value: -2 },
        ] })).resolves.toEqual({ 9906: 21.5, 1917: -2, 42: 0 });
        await expect(encodeLogitBias({ model: 'gpt-4', entries: [] })).resolves.toEqual({});
        await expect(bias('gpt-4', '')).resolves.toEqual({});
    });

    test('numeric JSON arrays preserve source Uint32Array coercion rather than invented token IDs', async () => {
        await expect(bias('qwen2', ' \n[-1,4294967297.9,-2.9,1e400,0,3.9]\t', -100)).resolves.toEqual({
            4294967295: -100, 1: -100, 4294967294: -100, 0: -100, 3: -100,
        });
        await expect(bias('gpt-4', '[]')).resolves.toEqual({});
    });

    test.each([
        ['[1,"2"]', [58, 16, 1359, 17, 1365]],
        ['[1,null]', [58, 16, 23945, 60]],
        ['[broken]', [58, 50009, 60]],
        ['[1,2,]', [58, 16, 11, 17, 11, 60]],
    ])('encodes nonnumeric or malformed bracket text %s literally', async (text, ids) => {
        await expect(bias('gpt-4', text)).resolves.toEqual(mapping(ids));
    });

    test('concurrent model switches do not dispose a tokenizer still in use', async () => {
        const requests = ['gpt-4o', 'qwen2', 'gpt-4', 'mistral', 'llama3', 'yi', 'gpt-4o'];
        const results = await Promise.all(requests.map(model => bias(model, 'Hello world')));
        expect(results).toEqual([
            mapping([13225, 2375]), mapping([9707, 1879]), mapping([9906, 1917]),
            mapping([22557, 1526]), mapping([9906, 1917]), mapping([25102, 1504]), mapping([13225, 2375]),
        ]);
    });

    test.each([NaN, Infinity, -Infinity, '1', undefined, null])('rejects nonfinite or nonnumeric bias %s', async value => {
        await expect(encodeLogitBias({ model: 'gpt-4', entries: [{ text: '[1]', value }] })).rejects.toThrow(/finite numeric/);
    });

    test.each([-100.01, 100.01])('rejects out-of-range bias %s', async value => {
        await expect(bias('gpt-4', '[1]', value)).rejects.toThrow(/between -100 and 100/);
    });

    test.each([undefined, {}, { model: 3, entries: [] }, { model: 'gpt-4', entries: {} }, { model: 'gpt-4', entries: [null] }, { model: 'gpt-4', entries: [{ text: 1, value: 0 }] }])('rejects malformed worker input %#', async input => {
        await expect(encodeLogitBias(input)).rejects.toThrow(TypeError);
    });

    test('bounds entries and UTF-8 aggregate bytes before encoding, even for Claude', async () => {
        const entry = { text: '[1]', value: 100 };
        await expect(encodeLogitBias({ model: 'gpt-4', entries: Array(1024).fill(entry) })).resolves.toEqual({ 1: 100 });
        await expect(encodeLogitBias({ model: 'gpt-4', entries: Array(1025).fill(entry) })).rejects.toThrow(/1024 entries/);
        await expect(bias('claude', 'é'.repeat(524288))).resolves.toEqual({});
        await expect(bias('claude', 'é'.repeat(524289))).rejects.toThrow(/1 MiB/);
        await expect(encodeLogitBias({ model: 'claude', entries: [
            { text: 'a'.repeat(524288), value: 1 }, { text: 'b'.repeat(524289), value: 1 },
        ] })).rejects.toThrow(/1 MiB/);
    });

    test('bounds unique IDs, not duplicates, and an over-limit request cannot poison later work', async () => {
        const ids = Array.from({ length: 65536 }, (_, id) => id);
        const accepted = await encodeLogitBias({ model: 'gpt-4', entries: [
            { text: JSON.stringify(ids), value: 2 }, { text: '[0,65535,0]', value: -3 },
        ] });
        expect(Object.keys(accepted)).toHaveLength(65536);
        expect(accepted[0]).toBe(-3);
        expect(accepted[1]).toBe(2);
        expect(accepted[65535]).toBe(-3);
        await expect(bias('gpt-4', JSON.stringify([...ids, 65536]))).rejects.toThrow(/65536 unique/);
        await expect(bias('gpt-4', '[7]')).resolves.toEqual({ 7: 7 });
    });

    test('encoding errors remain visible rather than silently omitting a requested bias', async () => {
        await expect(bias('gpt-4', '<|endoftext|>')).rejects.toThrow();
    });

    test('all packaged tokenizer bytes match the asset manifest and bounded gzip payloads', async () => {
        const manifest = JSON.parse(await fs.readFile(path.join(assetDirectory, 'manifest.json'), 'utf8'));
        for (const asset of manifest.assets) {
            const bytes = await fs.readFile(path.join(assetDirectory, asset.file));
            expect(bytes.byteLength).toBe(asset.bytes);
            expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
            if (asset.uncompressedBytes !== undefined) {
                expect(gunzipSync(bytes, { maxOutputLength: manifest.downloadLimits.decompressedBytes }).byteLength).toBe(asset.uncompressedBytes);
            }
        }
    });
});

describe('offline source-compatible world info string counts', () => {
    const texts = ['Hello world', '你好 café 🌍', 'Hello\nworld\n你好 café 🌍', '[1,2,3]', ' \n\t ', 'cafe\u0301'];
    // Source /openai/count calculations for [{content:text}], full=true: no role and no -2 adjustment.
    // The source encoder APIs and packaged assets supplied these literals independently of this runtime.
    const counts = [
        ['gpt-3.5-turbo', 8, 12, 16, 13, 8, 9],
        ['gpt-3.5-turbo-0301', 18, 22, 26, 23, 18, 19],
        ['gpt-4o', 8, 10, 14, 13, 8, 9],
        ['text-davinci-003', 8, 14, 18, 13, 10, 10],
        ['text-davinci-001', 8, 14, 18, 13, 10, 10],
        ['text-davinci-edit-001', 8, 14, 18, 13, 10, 10],
        ['llama', 2, 7, 10, 7, 4, 3],
        ['mistral', 2, 6, 9, 7, 4, 3],
        ['yi', 2, 7, 11, 7, 4, 4],
        ['gemma', 2, 4, 8, 7, 4, 2],
        ['jamba', 2, 8, 12, 7, 4, 3],
        ['claude', 2, 6, 10, 7, 2, 2],
        ['llama3', 2, 6, 10, 7, 2, 3],
        ['command-r', 2, 6, 10, 7, 2, 2],
        ['command-a', 2, 6, 10, 7, 2, 2],
        ['qwen2', 2, 5, 9, 7, 2, 2],
        ['nemo', 2, 5, 9, 7, 3, 4],
        ['deepseek', 2, 4, 8, 7, 2, 3],
    ];

    test.each(counts)('%s counts literal English, multilingual, multiline, numeric-array, whitespace and decomposed text', async (model, ...expected) => {
        for (let index = 0; index < texts.length; index++) {
            await expect(countWorldInfoTokens(model, texts[index])).resolves.toBe(expected[index]);
        }
        await expect(countWorldInfoTokens(model, '')).resolves.toBe(0);
    });

    test.each([
        ['gpt-4-32k-0613', 8], ['gpt-4-turbo', 8], ['gpt-3.5-turbo-instruct-0914', 8],
        ['gpt-4o-mini', 8], ['chatgpt-4o-latest', 8], ['gpt-4.1-mini', 8], ['gpt-4.5-preview', 8],
        ['gpt-5.2', 8], ['gpt-6-astra', 8], ['o1', 8], ['o1-preview-2024-09-12', 8],
        ['o1-mini', 8], ['o3-mini', 8], ['o3', 8], ['o4-mini', 8],
        ['meta/llama-3.3-70b', 2], ['meta/llama-2-70b', 2], ['mistral-large', 2], ['yi-large', 2],
        ['gemini-2.5-pro', 2], ['learnlm-2.0', 2], ['jamba-large', 2], ['qwen2.5', 2],
        ['command-r-plus', 2], ['command-a-03-2025', 2], ['deepseek-r1', 2], ['claude-sonnet-4', 2],
        ['gpt2', 8], ['unknown-model', 8], ['LLAMA', 8], ['Claude', 8], ['', 8],
        ['gpt-4-claude', 8], ['gpt-4o-gpt-3.5-turbo-0301', 18],
    ])('preserves backend model normalization and raw-query overhead for %s', async (model, expected) => {
        await expect(countWorldInfoTokens(model, 'Hello world')).resolves.toBe(expected);
    });

    test('keeps backend family precedence rather than matching a different tokenizer substring', async () => {
        await expect(countWorldInfoTokens('mistral-nemo', '你好 café 🌍')).resolves.toBe(6);
        await expect(countWorldInfoTokens('claude-llama3', 'cafe\u0301')).resolves.toBe(2);
        await expect(countWorldInfoTokens('deepseek-gemma', '你好 café 🌍')).resolves.toBe(4);
    });

    test.each([undefined, null, 1, {}, [], [1, 2, 3]])('returns zero for non-string input %j before loading any tokenizer', async text => {
        await expect(countWorldInfoTokens('claude', text)).resolves.toBe(0);
    });

    test('retains only message and padding overhead when source tiktoken rejects special-token content', async () => {
        await expect(countWorldInfoTokens('gpt-4', '<|endoftext|>')).resolves.toBe(6);
        await expect(countWorldInfoTokens('gpt-3.5-turbo-0301', '<|endoftext|>')).resolves.toBe(16);
        await expect(countWorldInfoTokens('gpt-4', 'Hello world')).resolves.toBe(8);
    });

    test('loads packaged Claude assets, exposes load failures without invented byte counts, and recovers', async () => {
        await countWorldInfoTokens('llama3', 'Hello world');
        const open = fs.open.bind(fs);
        const failure = Object.assign(new Error('Missing Claude tokenizer fixture'), { code: 'ENOENT' });
        const spy = jest.spyOn(fs, 'open').mockImplementation((file, ...args) => {
            if (file === path.join(assetDirectory, 'claude.json')) return Promise.reject(failure);
            return open(file, ...args);
        });
        try {
            await expect(countWorldInfoTokens('claude', '')).resolves.toBe(0);
            await expect(countWorldInfoTokens('claude', 'Hello world')).rejects.toBe(failure);
        } finally {
            spy.mockRestore();
        }
        await expect(countWorldInfoTokens('claude', 'Hello world')).resolves.toBe(2);
    });

    test('shares the encoder lease with bias requests across concurrent family switches', async () => {
        await expect(Promise.all([
            countWorldInfoTokens('claude', 'Hello world'),
            bias('qwen2', 'Hello world'),
            countWorldInfoTokens('command-a', 'Hello\nworld\n你好 café 🌍'),
            bias('gpt-4', 'Hello world'),
            countWorldInfoTokens('gpt-4o', '你好 café 🌍'),
            countWorldInfoTokens('mistral', '你好 café 🌍'),
            countWorldInfoTokens('claude', '[1,2,3]'),
        ])).resolves.toEqual([2, mapping([9707, 1879]), 10, mapping([9906, 1917]), 10, 6, 7]);
    });

    test('bounds actual UTF-8 text bytes, accepts exactly 1 MiB, and does not impose bias ID limits on counts', async () => {
        await expect(countWorldInfoTokens('gpt-4', 'x\n'.repeat(524288))).resolves.toBe(1048582);
        await expect(countWorldInfoTokens('gpt-4', 'hello '.repeat(65537))).resolves.toBe(65544);
        await expect(countWorldInfoTokens('gpt-4', 'x'.repeat(1048577))).rejects.toThrow(/1 MiB/);
        await expect(countWorldInfoTokens('claude', 'é'.repeat(524289))).rejects.toThrow(/1 MiB/);
        await expect(countWorldInfoTokens('claude', 'Hello world')).resolves.toBe(2);
    });

    test.each([undefined, null, 3, {}])('rejects non-string models %j for nonempty text', async model => {
        await expect(countWorldInfoTokens(model, 'Hello world')).rejects.toThrow(TypeError);
    });
});
