import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { encoding_for_model } from 'tiktoken';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { buildPrompt, countSourceTokens, trimSourceTokens, withNativeDisplayEvaluation } from '../dist/src/headless/prompt.js';
import { serverDirectory } from '../dist/src/server-directory.js';

const roots = [];
const session = (model = 'gpt-4', power = {}) => ({ settings: {
    main_api: 'openai', power_user: power,
    oai_settings: { chat_completion_source: 'openai', openai_model: model },
} });
const estimate = (text, padding) => Math.ceil(Buffer.byteLength(text, 'utf8') / 3.35) + padding;
function encodedCount(model, text) {
    const encoder = encoding_for_model(model);
    try { return encoder.encode(text).length; } finally { encoder.free(); }
}
afterEach(() => {
    jest.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function scannerFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-source-token-count-'));
    roots.push(root);
    const worlds = path.join(root, 'worlds');
    fs.mkdirSync(worlds);
    fs.writeFileSync(path.join(worlds, 'Book.json'), JSON.stringify({ entries: { 1: {
        uid: 1, content: 'Original lore', key: ['alpha'], keysecondary: [], position: 0, order: 100,
    } } }));
    const source = session();
    source.directories = { root, worlds };
    source.userName = 'Reader';
    source.extensionSettings = {};
    Object.assign(source.settings.oai_settings, {
        openai_max_context: 4096, openai_max_tokens: 100,
        prompts: [{ identifier: 'main', content: 'Main' }],
        prompt_order: [{ character_id: 100001, order: ['main', 'worldInfoBefore', 'worldInfoAfter', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }],
    });
    source.settings.world_info_settings = { world_info: { globalSelect: ['Book'] }, world_info_depth: 2 };
    const character = { name: 'Aria', description: 'Character' };
    const chat = [{ chat_metadata: {} }, { name: 'Reader', is_user: true, mes: 'alpha' }];
    return { source, build: options => buildPrompt(source, character, chat, { type: 'normal', characterId: 'Aria', chatId: 'Chat', ...options }) };
}

describe('source browser token counting through the real offline worker', () => {
    test.each([['gpt-4', 8], ['gpt-3.5-turbo-0301', 18]])('%s includes source single-message full-count overhead', async (model, count) => {
        expect(await countSourceTokens(session(model), { text: 'Hello world' })).toBe(count);
    }, 15000);

    test('captures the selected model per invocation and observes later model changes', async () => {
        const source = session('gpt-4');
        const first = countSourceTokens(source, { text: 'Hello world' });
        source.settings.oai_settings.openai_model = 'gpt-3.5-turbo-0301';
        expect(await first).toBe(8);
        expect(await countSourceTokens(source, { text: 'Hello world' })).toBe(18);
        source.settings.oai_settings = { chat_completion_source: 'custom', custom_model: 'gpt-4o' };
        const text = 'お誕生日おめでとう';
        expect(await countSourceTokens(source, { text })).toBe(encodedCount('gpt-4o', text) + 6);
    });

    test('real counting encodes UTF8 content, not character length, bytes/3.35 or explicit token-ID syntax', async () => {
        for (const text of ['你好，🙂 café\nお誕生日おめでとう', '[1,2,3]']) {
            expect(await countSourceTokens(session(), { text })).toBe(encodedCount('gpt-4', text) + 6);
        }
    });

    test('only padding equal to the saved effective setting selects the UTF8 estimate', async () => {
        const text = '你好🙂 Hello world';
        const source = session('gpt-4', { token_padding: 7, tokenizer: 0 });
        const real = encodedCount('gpt-4', text) + 6;
        expect(await countSourceTokens(source, { text })).toBe(real);
        expect(await countSourceTokens(source, { text, padding: 64 })).toBe(real);
        expect(await countSourceTokens(source, { text, padding: 0 })).toBe(real);
        const captured = countSourceTokens(source, { text, padding: 7 });
        source.settings.power_user.token_padding = 12;
        expect(await captured).toBe(estimate(text, 7));
        expect(await countSourceTokens(source, { text, padding: 7 })).toBe(real);
        expect(await countSourceTokens(source, { text, padding: 12 })).toBe(estimate(text, 12));
        expect(await countSourceTokens(session(), { text, padding: 64 })).toBe(estimate(text, 64));
        expect(await countSourceTokens(session('gpt-4', { token_padding: 0 }), { text, padding: 0 })).toBe(estimate(text, 0));
        expect(await countSourceTokens(session('gpt-4', { token_padding: -0.5 }), { text, padding: -0.5 })).toBe(estimate(text, -0.5));
    });

    test.each([undefined, 64, 7])('empty text returns zero even with padding %s', async padding => {
        expect(await countSourceTokens(session(), { text: '', padding })).toBe(0);
    });

    test('does not transfer credentials, URLs or arbitrary session settings to the worker', async () => {
        const source = session();
        source.settings.oai_settings.proxy_password = () => 'private';
        source.settings.oai_settings.custom_url = () => 'private endpoint';
        source.settings.privateState = Symbol('not structured-cloneable');
        expect(await countSourceTokens(source, { text: 'Hello world' })).toBe(8);
    });

    test.each([undefined, null, {}, { text: 3 }, { text: null }, { text: ['Hello'] }])('rejects invalid text input %j', async input => {
        await expect(countSourceTokens(session(), input)).rejects.toMatchObject({ status: 422, code: 'validation' });
    });

    test.each([NaN, Infinity, -Infinity, '64', null, {}, []])('rejects nonfinite or nonnumeric padding %s', async padding => {
        await expect(countSourceTokens(session(), { text: 'Hello', padding })).rejects.toMatchObject({ status: 422, code: 'validation' });
    });

    test('rejects unsupported main APIs without guessing a tokenizer', async () => {
        const source = session();
        source.settings.main_api = 'unknown';
        await expect(countSourceTokens(source, { text: 'Hello' })).rejects.toMatchObject({ status: 422, code: 'unsupported' });
    });

    test.each(['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'])('counts %s text with the saved offline tokenizer and no Chat Completion overhead', async main_api => {
        const source = { settings: { main_api, power_user: { tokenizer: 0 } } };
        expect(await countSourceTokens(source, { text: 'Hello world' })).toBe(Math.ceil(11 / 3.35));
        expect(await countSourceTokens(source, { text: 'Hello world', padding: 7 })).toBe(Math.ceil(11 / 3.35) + 7);
        expect(await countSourceTokens(source, { text: '', padding: 7 })).toBe(0);
    });

    test('enforces the 1 MiB UTF8 boundary before worker admission', async () => {
        const text = 'é'.repeat(524288);
        expect(await countSourceTokens(session(), { text, padding: 64 })).toBe(estimate(text, 64));
        await expect(countSourceTokens(session(), { text: `${text}é` })).rejects.toMatchObject({ status: 413, code: 'validation' });
        await expect(countSourceTokens(session(), { text: 'a'.repeat(1048577) })).rejects.toMatchObject({ status: 413, code: 'validation' });
    });

    test('rejects an already cancelled count and removes a cancelled queued count without harming its neighbors', async () => {
        const early = new AbortController();
        early.abort();
        await expect(countSourceTokens(session(), { text: 'Hello world' }, early.signal)).rejects.toMatchObject({ status: 409, message: 'Native token counting was cancelled.' });
        const queued = new AbortController();
        const first = countSourceTokens(session(), { text: 'Hello world' });
        const second = countSourceTokens(session(), { text: 'Hello world' }, queued.signal);
        const rejected = expect(second).rejects.toMatchObject({ status: 409, message: 'Native token counting was cancelled.' });
        // Both provider-model resolutions admit their jobs before any worker result event.
        await Promise.resolve();
        queued.abort();
        await rejected;
        expect(await first).toBe(8);
        expect(await countSourceTokens(session(), { text: 'Hello world' })).toBe(8);
    });

    test('cancels an active worker count and allows the next real count to complete', async () => {
        const controller = new AbortController();
        const post = Worker.prototype.postMessage;
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            const result = post.call(this, message, ...args);
            if (message.payload?.operation === 'tokenCount') {
                spy.mockRestore();
                controller.abort();
            }
            return result;
        });
        await expect(countSourceTokens(session(), { text: 'Hello world' }, controller.signal)).rejects.toMatchObject({ status: 409, message: 'Native token counting was cancelled.' });
        expect(await countSourceTokens(session(), { text: 'Hello world' })).toBe(8);
    }, 15000);

    test('bounds queued counts and drains accepted requests after overflow', async () => {
        const results = await Promise.allSettled(Array.from({ length: 34 }, () => countSourceTokens(session(), { text: 'Hello world' })));
        expect(results.filter(result => result.status === 'rejected').map(result => result.reason)).toEqual([
            expect.objectContaining({ status: 429, code: 'validation' }),
        ]);
        expect(results.filter(result => result.status === 'fulfilled').map(result => result.value)).toEqual(Array(33).fill(8));
        expect(await countSourceTokens(session(), { text: 'Hello world' })).toBe(8);
    });

    test('allows awaited real counts inside loaded and scan-done callbacks without opening native reentry', async () => {
        const f = scannerFixture();
        const observed = [];
        const built = await f.build({
            onWorldInfoEntriesLoaded: async lores => {
                const count = await countSourceTokens(f.source, { text: 'Hello world' });
                observed.push(['loaded', count]);
                observed.push(['loaded-trim', await trimSourceTokens(f.source, { text: 'Hello world', limit: 1, direction: 'start' })]);
                await expect(f.build()).rejects.toThrow(/callback/i);
                lores.globalLore[0].content = `Counted ${count} tokens`;
            },
            onWorldInfoScanDone: async () => {
                observed.push(['scan', await countSourceTokens(f.source, { text: 'Hello world' })]);
                observed.push(['scan-trim', await trimSourceTokens(f.source, { text: 'Hello world', limit: 1 })]);
            },
        });
        expect(observed).toEqual([['loaded', 8], ['loaded-trim', 'Hello'], ['scan', 8], ['scan-trim', ' world']]);
        expect(built.messages.map(message => message.content).join('\n')).toContain('Counted 8 tokens');
    }, 15000);

    test('does not broaden the integrity display lane to arbitrary token operations', async () => {
        await expect(withNativeDisplayEvaluation(() => countSourceTokens(session(), { text: 'Hello world' }))).rejects.toMatchObject({ status: 409, code: 'conflict' });
        await expect(withNativeDisplayEvaluation(() => trimSourceTokens(session(), { text: 'Hello world', limit: 1 }))).rejects.toMatchObject({ status: 409, code: 'conflict' });
    });
});

describe('source token trimming through the real offline worker', () => {
    test.each([
        [undefined, 1, ' world'], ['end', 1, ' world'], ['start', 1, 'Hello'], ['other', 1, ' world'],
        ['start', 1.9, 'Hello'], ['end', 1.9, ' world'], ['start', 0.5, ''], [undefined, 0.5, 'Hello world'],
        [undefined, 8, 'Hello world'], ['start', Infinity, 'Hello world'], [undefined, NaN, 'Hello world'],
        [undefined, 0, ''], ['start', -1, ''], [undefined, -Infinity, ''],
    ])('preserves source direction=%s and limit=%s semantics', async (direction, limit, expected) => {
        expect(await trimSourceTokens(session(), { text: 'Hello world', limit, direction })).toBe(expected);
    });

    test('empty input and invalid/nonpositive limits return before unsupported tokenizer selection', async () => {
        const source = session(); source.settings.main_api = 'kobold';
        expect(await trimSourceTokens(source, { text: '', limit: 1 })).toBe('');
        expect(await trimSourceTokens(source, { text: 'Hello world', limit: NaN })).toBe('Hello world');
        expect(await trimSourceTokens(source, { text: 'Hello world', limit: 0 })).toBe('');
    });

    test('special-token encoding failure retains full-count overhead and the source inverted substring fallback', async () => {
        const text = '<|endoftext|>abcdef';
        expect(await countSourceTokens(session(), { text })).toBe(6);
        expect(await trimSourceTokens(session(), { text, limit: 2, direction: 'start' })).toBe('ftext|>abcdef');
        expect(await trimSourceTokens(session(), { text, limit: 2 })).toBe('<|endoftext|>');
        expect(await trimSourceTokens(session(), { text, limit: 6, direction: 'start' })).toBe(text);
    });

    test('captures the selected model and ignores shadow padding and saved tokenizer overrides', async () => {
        const source = session('gpt-4', { tokenizer: 0, token_padding: 0 });
        const text = 'お誕生日おめでとう';
        const expected = model => {
            const encoder = encoding_for_model(model);
            try { return new TextDecoder().decode(encoder.decode(encoder.encode(text).slice(-2))); }
            finally { encoder.free(); }
        };
        const first = trimSourceTokens(source, { text, limit: 2 });
        source.settings.oai_settings.openai_model = 'gpt-4o';
        expect(await first).toBe(expected('gpt-4'));
        expect(await trimSourceTokens(source, { text, limit: 2 })).toBe(expected('gpt-4o'));
    });

    test.each([['llama', 'llama'], ['claude', 'claude'], ['gpt-4-llama', 'llama']])('%s uses the actual packaged %s encoder and source decoder', async (model, family) => {
        const assets = path.join(serverDirectory, 'default/content/tokenizers');
        const text = 'Hello world, café 你好 😀';
        let encode, decode, dispose;
        if (family === 'llama') {
            const { SentencePieceProcessor } = await import('@agnai/sentencepiece-js');
            const tokenizer = new SentencePieceProcessor();
            await tokenizer.load(path.join(assets, 'llama.model'));
            encode = value => tokenizer.encodeIds(value);
            decode = ids => ids.map(id => tokenizer.decodeIds([id])).join('');
            dispose = () => tokenizer.processor.delete();
        } else {
            const { Tokenizer } = await import('@agnai/web-tokenizers');
            const tokenizer = await Tokenizer.fromJSON(fs.readFileSync(path.join(assets, 'claude.json')));
            encode = value => Array.from(tokenizer.encode(value));
            decode = ids => tokenizer.decode(new Int32Array(ids));
            dispose = () => tokenizer.dispose();
        }
        try {
            const ids = Array.from(encode(text));
            // /count prefers GPT-4 while /openai/encode prefers llama in this mixed name.
            if (model === 'gpt-4-llama') expect(await countSourceTokens(session(model), { text })).toBe(encodedCount('gpt-4', text) + 6);
            for (const direction of ['start', 'end']) {
                const expected = decode(direction === 'start' ? ids.slice(0, 2) : ids.slice(-2));
                expect(await trimSourceTokens(session(model), { text, limit: 2, direction })).toBe(expected);
            }
        } finally { dispose(); }
    }, 15000);

    test('loads compressed web-tokenizer assets when trimming qwen2', async () => {
        const { Tokenizer } = await import('@agnai/web-tokenizers');
        const tokenizer = await Tokenizer.fromJSON(gunzipSync(fs.readFileSync(path.join(serverDirectory, 'default/content/tokenizers/qwen2.json.gz'))));
        const text = 'Hello world, café 你好 😀';
        try {
            const ids = Array.from(tokenizer.encode(text));
            expect(await trimSourceTokens(session('qwen2'), { text, limit: 2 })).toBe(tokenizer.decode(new Int32Array(ids.slice(-2))));
        } finally { tokenizer.dispose(); }
    }, 15000);

    test.each([undefined, null, {}, { text: 3, limit: 1 }, { text: ['Hello'], limit: 1 }, { text: 'Hello', limit: '1' }])('rejects invalid trim input %j', async input => {
        await expect(trimSourceTokens(session(), input)).rejects.toMatchObject({ status: 422, code: 'validation' });
    });

    test('rejects UTF8 oversize and unsupported APIs without returning the original as a fallback', async () => {
        await expect(trimSourceTokens(session(), { text: '界'.repeat(349526), limit: 1 })).rejects.toMatchObject({ status: 413, code: 'validation' });
        const source = session(); source.settings.main_api = 'kobold';
        await expect(trimSourceTokens(source, { text: 'Hello', limit: 1 })).rejects.toMatchObject({ status: 422, code: 'unsupported' });
    });

    test('cancels queued trimming without affecting neighboring token operations', async () => {
        const early = new AbortController();
        early.abort();
        await expect(trimSourceTokens(session(), { text: 'Hello world', limit: 1 }, early.signal)).rejects.toMatchObject({ status: 409, message: 'Native token trimming was cancelled.' });

        const controller = new AbortController();
        const first = countSourceTokens(session(), { text: 'Hello world' });
        const pending = trimSourceTokens(session(), { text: 'Hello world', limit: 1 }, controller.signal);
        const rejected = expect(pending).rejects.toMatchObject({ status: 409, message: 'Native token trimming was cancelled.' });
        await Promise.resolve(); controller.abort();
        await rejected;
        expect(await first).toBe(8);
        expect(await trimSourceTokens(session(), { text: 'Hello world', limit: 1 })).toBe(' world');
        await expect(trimSourceTokens(session(), { text: 'Hello world', limit: 1 }, controller.signal)).rejects.toMatchObject({ status: 409, message: 'Native token trimming was cancelled.' });

        const post = Worker.prototype.postMessage, active = new AbortController();
        let admitted = false;
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            const result = post.call(this, message, ...args);
            if (message.payload?.operation === 'tokenTrim') { admitted = true; spy.mockRestore(); active.abort(); }
            return result;
        });
        try {
            await expect(trimSourceTokens(session(), { text: 'Hello world', limit: 1 }, active.signal)).rejects.toMatchObject({ status: 409, message: 'Native token trimming was cancelled.' });
            expect(admitted).toBe(true);
            expect(await countSourceTokens(session(), { text: 'Hello world' })).toBe(8);
        } finally { spy.mockRestore(); }
    });
});
