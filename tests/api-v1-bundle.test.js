import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { serverDirectory } from '../dist/src/server-directory.js';

const SCRIPT = path.join(serverDirectory, 'scripts', 'build-companion-bundle.mjs');
let out;
let manifest;

beforeAll(() => {
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'st-bundle-test-'));
    execFileSync(process.execPath, [SCRIPT, '--out', out], { cwd: serverDirectory, encoding: 'utf8' });
    manifest = JSON.parse(fs.readFileSync(path.join(out, 'companion-bundle.json'), 'utf8'));
});

afterAll(() => {
    fs.rmSync(out, { recursive: true, force: true });
});

describe('companion bundle builder', () => {
    test('writes a self-describing manifest', () => {
        expect(manifest.schema).toBe(1);
        expect(manifest.service).toBe('messenger-sillytavern');
        expect(manifest.entry).toBe('dist/src/headless-companion.js');
        expect(manifest.fileCount).toBeGreaterThan(20);
        expect(manifest.nodeEngine).toBe('>=20');
    });

    test('contains the entry, headless runtime and defaults', () => {
        expect(fs.existsSync(path.join(serverDirectory, 'dist/dist'))).toBe(false);
        for (const file of [
            'dist/src/headless-companion.js',
            'dist/src/endpoints/api-v1.js',
            'dist/src/headless/runtime.js',
            'dist/src/headless/prompt-worker.js',
            'dist/src/headless/source-token-worker.js',
            'dist/src/headless/text-core.js',
            'dist/src/headless/regex-runtime.js',
            'dist/src/headless/regex-management.js',
            'dist/src/headless/prompt-core.js',
            'dist/src/headless/prompt-runtime/compat/engine.js',
            'dist/src/headless/prompt-runtime/compat/manager.js',
            'dist/src/headless/prompt-runtime/compat/reasoning-defaults.js',
            'dist/src/headless/prompt-runtime/compat/manifest.json',
            'dist/src/headless/world-info-runtime/compat/engine.js',
            'dist/src/headless/world-info-runtime/compat/authors-note.js',
            'dist/src/headless/world-info-runtime/compat/manifest.json',
            'dist/src/headless/macro-runtime/compat/manifest.json',
            'dist/src/headless/macro-runtime/compat/engine/MacroParser.js',
            'dist/src/headless/macro-runtime/compat/definitions/variable-macros.js',
            'dist/src/headless/plugin-worker.js',
            'dist/src/headless/extension-runtime/display-macro-runtime.js',
            'dist/src/headless/plugin-context.js',
            'default/content/settings.json',
            'default/content/companion-user.png',
            'default/content/source-sounds/message.mp3',
            'default/content/presets/openai/Default.json',
            'default/content/themes/Dark Lite.json',
            'default/content/themes/Celestial Macaron.json',
            'default/content/presets/instruct/Alpaca.json',
            'default/config.yaml',
            'package.json',
            'pnpm-lock.yaml',
        ]) {
            expect(fs.existsSync(path.join(out, file))).toBe(true);
        }
    });

    test('ships every pinned offline tokenizer byte without requiring runtime downloads', () => {
        const relative = 'default/content/tokenizers';
        const source = JSON.parse(fs.readFileSync(path.join(serverDirectory, relative, 'manifest.json'), 'utf8'));
        for (const asset of source.assets) {
            const bytes = fs.readFileSync(path.join(out, relative, asset.file));
            expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
        }
        expect(manifest.externalPackages).toEqual(expect.arrayContaining(['tiktoken', '@agnai/web-tokenizers', '@agnai/sentencepiece-js']));
    });

    test.each([
        ['ai4.png', 53230, '019003a4430866daa5834f00efb9abbb996cac4f0111feff1ef50f5db3d7ebae'],
        ['five.png', 32292, 'daa9f8391415d070d55d21d20aa485953c5e3f7e16d5391e1e74b06f0e5f68df'],
        ['quill.png', 28382, 'e5acbe75222c77503fb8eebce13b82ea804e290575582c713a7fb98d4be9dde6'],
        ['user-default.png', 51868, 'ddf571f53289685b253d455a05f92b5ba1c11683314db2c1350a8542a5f83a0f'],
    ])('ships the exact upstream stock image %s', (name, size, sha256) => {
        // Digests are from SillyTavern-upstream-release/public/img, not generated placeholders.
        const relative = path.join('default/content/source-avatars', name);
        const source = fs.readFileSync(path.join(serverDirectory, relative));
        const packaged = fs.readFileSync(path.join(out, relative));
        expect(source.length).toBe(size);
        expect(createHash('sha256').update(source).digest('hex')).toBe(sha256);
        expect(packaged.equals(source)).toBe(true);
    });
    test('ships every offline model icon without exposing upstream static routes', () => {
        const relative = 'default/content/source-model-icons';
        for (const name of fs.readdirSync(path.join(serverDirectory, relative))) expect(fs.readFileSync(path.join(out, relative, name))).toEqual(fs.readFileSync(path.join(serverDirectory, relative, name)));
    });

    test('ships the original source message sound without runtime downloads', () => {
        const relative = 'default/content/source-sounds/message.mp3', source = fs.readFileSync(path.join(serverDirectory, relative));
        expect(source.length).toBe(8816);
        expect(createHash('sha256').update(source).digest('hex')).toBe('aefcde00c6f84cbbb6bef646d10c5e7041a4d62801c1fe842591ab71f7e023e0');
        expect(fs.readFileSync(path.join(out, relative))).toEqual(source);
    });

    test('ships extension assets without the browser SPA, user data or dev artifacts', () => {
        expect(fs.existsSync(path.join(out, 'compat-source/upstream/scripts/extensions/regex/manifest.json'))).toBe(true);
        expect(fs.existsSync(path.join(out, 'compat-source/upstream/index.html'))).toBe(false);
        expect(fs.existsSync(path.join(out, 'node_modules'))).toBe(false);
        expect(fs.existsSync(path.join(out, 'data'))).toBe(false);
        expect(fs.existsSync(path.join(out, 'config.yaml'))).toBe(false);
    });

    test('resolves the full relative import graph', () => {
        for (const file of ['dist/src/express-common.js', 'dist/src/users.js', 'dist/src/util.js', 'dist/src/endpoints/secrets.js']) {
            expect(fs.existsSync(path.join(out, file))).toBe(true);
        }
        expect(manifest.externalPackages).toContain('express');
    });

    test('regenerating is deterministic and idempotent', () => {
        const before = manifest.fileCount;
        execFileSync(process.execPath, [SCRIPT, '--out', out], { cwd: serverDirectory, encoding: 'utf8' });
        const again = JSON.parse(fs.readFileSync(path.join(out, 'companion-bundle.json'), 'utf8'));
        expect(again.fileCount).toBe(before);
        expect(again.stVersion).toBe(manifest.stVersion);
    });
});
