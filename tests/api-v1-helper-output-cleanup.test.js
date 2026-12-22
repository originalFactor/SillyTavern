import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from '@jest/globals';
import { runNativeText } from '../dist/src/headless/prompt.js';
import { regex_placement } from '../dist/src/headless/regex-runtime.js';

const roots = [];
function session(powerUser = {}, regex = []) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-helper-output-'));
    roots.push(root);
    return {
        directories: { root },
        userName: 'Reader',
        extensionSettings: { regex, variables: { global: {} } },
        settings: {
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'openai' },
            world_info_settings: {},
            power_user: powerUser,
            extension_settings: { regex, variables: { global: {} } },
        },
    };
}

async function clean(powerUser, text, extra = {}, regex = []) {
    return runNativeText(session(powerUser, regex), { name: 'Aria' }, [{ chat_metadata: { variables: {} } }], {
        mode: 'helperOutput', text, characterId: 'Aria', ...extra,
    });
}

afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('native Helper output cleanup', () => {
    test.each([
        ['{', []], ['{}', []], ['null', []],
        [JSON.stringify(['', null, 2, ' ', '{{char}}']), [' ', 'Aria']],
    ])('prepares source provider stops from %s without treating malformed or non-string entries as stops', async (custom_stopping_strings, expected) => {
        const result = await runNativeText(session({ custom_stopping_strings }), { name: 'Aria' }, [{ chat_metadata: { variables: {} } }], { mode: 'helperStops' });
        expect(result.stoppingStrings).toEqual(expected);
        expect(result.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
    });

    test.each(['invalid JSON', '{}', '["PERMANENT"]'])('appends literal ephemeral stops after permanent setting %p for provider and stream cleanup', async custom_stopping_strings => {
        const ephemeralStoppingStrings = ['{{incvar::not_expanded}}STOP', ''];
        const result = await runNativeText(session({ custom_stopping_strings }), { name: 'Aria' }, [{ chat_metadata: { variables: {} } }], { mode: 'helperStops', ephemeralStoppingStrings });
        expect(result.stoppingStrings).toEqual([...(custom_stopping_strings.startsWith('[') ? ['PERMANENT'] : []), ...ephemeralStoppingStrings]);
        expect(result.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
        expect((await clean({ custom_stopping_strings }, 'reply {{incvar::not_expanded}}ST', { ephemeralStoppingStrings })).text).toBe('reply');
        expect((await clean({ custom_stopping_strings }, 'reply {{incvar::not_expanded}}ST', { ephemeralStoppingStrings, stoppingStrings: [] })).text).toBe('reply {{incvar::not_expanded}}ST');
    });

    test('keeps explicitly disabled stop macros literal during request preparation', async () => {
        const value = '{{setvar::stop_seen::yes}}STOP';
        const result = await runNativeText(session({ custom_stopping_strings: JSON.stringify([value]), custom_stopping_strings_macro: false }), {}, [{ chat_metadata: { variables: {} } }], { mode: 'helperStops' });
        expect(result.stoppingStrings).toEqual([value]);
        expect(result.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
    });

    test('expands default-enabled stop macros and reports AI regex macro effects without persisting them', async () => {
        const regex = [{
            findRegex: '/result/g', replaceString: '{{setglobalvar::regex_used::yes}}Result',
            placement: [regex_placement.AI_OUTPUT], trimStrings: [],
        }];
        const result = await clean({ custom_stopping_strings: '["{{setvar::stop_seen::yes}}STOP"]' }, 'result yesSTOP', {}, regex);
        expect(result.text).toBe('Result yes');
        expect(result.macroEffects).toMatchObject({
            localDirty: true,
            metadata: { variables: { stop_seen: 'yes' } },
            globalDirty: true,
            globals: { regex_used: 'yes' },
        });
        expect(result.warnings).toEqual({ macroWarnings: [], regexWarnings: [] });
    });

    test('removes the longest partial stop suffix and preserves positional-call name and bias semantics', async () => {
        const result = await clean({ user_prompt_bias: 'MUST NOT PREPEND' }, 'User: wrong\nAria: helloABC', {
            stoppingStrings: ['ABCD'], displayIncompleteSentences: false,
        });
        expect(result.text).toBe('User: wrong\nhello');
    });

    test('uses cleanup defaults and distinguishes live, final, and reasoning-prefix trimming', async () => {
        const defaults = await clean({}, '**  bold  **\n\nunfinished');
        expect(defaults.text).toBe('**bold**\n\nunfinished');

        const power = { trim_sentences: true, auto_fix_generated_markdown: true, trim_spaces: true };
        const live = await clean(power, '  **  Hi  **. unfinished  ', { displayIncompleteSentences: true });
        const final = await clean(power, '  **  Hi  **. unfinished  ', { displayIncompleteSentences: false });
        const prefixed = await clean(power, '  plain', { displayIncompleteSentences: false, reasoningPrefix: 'admitted prompt prefix' });
        expect(live.text).toBe('**Hi**. unfinished');
        expect(final.text).toBe('**Hi**.');
        expect(prefixed.text).toBe('  plain');
    });

    test.each(['openai', 'kobold', 'koboldhorde', 'novel', 'textgenerationwebui'])('source output uses sparse switch and instruct defaults for %s', async main_api => {
        const current = session(); current.settings.main_api = main_api;
        const options = { mode: 'sourceOutput', sourceOrdinary: true, sourceType: 'normal', characterId: 'Aria', text: 'Aria: ** bold **  ' };
        const chat = [{ chat_metadata: { variables: {} } }];
        expect((await runNativeText(current, { name: 'Aria' }, chat, options)).text).toBe('**bold**');
        current.settings.power_user = { allow_name1_display: true, allow_name2_display: true, trim_spaces: false, auto_fix_generated_markdown: false };
        expect((await runNativeText(current, { name: 'Aria' }, chat, { ...options, text: '  Aria: ** bold **  ' })).text).toBe('  Aria: ** bold **');
    });
    test('empty output skips stop-macro and regex macro effects', async () => {
        const regex = [{
            findRegex: '/.*/g', replaceString: '{{setglobalvar::regex_used::yes}}changed',
            placement: [regex_placement.AI_OUTPUT], trimStrings: [],
        }];
        const result = await clean({ custom_stopping_strings: '["{{setvar::stop_seen::yes}}STOP"]' }, '', {}, regex);
        expect(result.text).toBe('');
        expect(result.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
    });
});
