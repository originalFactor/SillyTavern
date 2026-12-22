import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { readSettings, writeSettings, writeChat } from '../dist/src/headless/session.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';

// Suspend delivery of a real worker result, not a replacement macro/regex engine.
const nativePrompt = await import('../dist/src/headless/prompt.js');
let gate, evaluationCalls;
jest.unstable_mockModule('../dist/src/headless/prompt.js', () => ({
    ...nativePrompt,
    runNativeText: async (...args) => {
        evaluationCalls++;
        const result = await nativePrompt.runNativeText(...args);
        if (gate) { const current = gate; gate = null; current.enter(); await current.wait; }
        return result;
    },
}));
const { refreshPersonaGreeting, refreshCharacterGreeting } = await import('../dist/src/headless/persona-greeting.js');
const image = fs.readFileSync(new URL('../default/content/companion-user.png', import.meta.url));
let root, directories, session, file, cardFile, header, original, pending, blocked;
const selection = () => ({ characterId: 'hero', chatId: 'room' });
const stored = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
function configure(update) { const settings = readSettings(directories); update(settings); writeSettings(directories, settings); }
function card(first_mes = 'Hello {{user}}', alternate_greetings = [], extensions = {}) {
    fs.writeFileSync(cardFile, writeCard(image, JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Hero', first_mes, alternate_greetings, extensions, vendorCard: { keep: true } } }), { preserveSpec: true }));
}
function suspend() {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    blocked = { enter, release, entered, wait };
    gate = blocked;
    return blocked;
}
const script = (findRegex, replaceString, more = {}) => ({ placement: [2], findRegex, replaceString, trimStrings: [], ...more });

beforeAll(() => setConfigFilePath(path.resolve('default/config.yaml')));
beforeEach(() => {
    clearGenerations(); gate = null; evaluationCalls = 0; pending = null; blocked = null;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persona-greeting-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'New Persona', user_avatar: 'new.png', main_api: 'openai',
        power_user: { personas: { 'old.png': 'Old Persona', 'new.png': 'New Persona' }, persona_descriptions: { 'old.png': { description: 'Old description' }, 'new.png': { description: 'New description' } }, persona_description: 'New description', experimental_macro_engine: true },
        extension_settings: { variables: { global: { seen: 0, keep: 'global' } }, regex: [], privateExtension: { credential: 'never-return-this' } },
        oai_settings: { preset_settings_openai: 'Owned', openai_api_key: 'never-return-key', custom_url: 'https://private.invalid' },
    });
    // Deliberately stale host identity: source Helper scripts can outlive a switch.
    session = { handle: 'persona-greeting-test', directories, settings: { ...readSettings(directories), username: 'Old Persona', user_avatar: 'old.png' }, extensionSettings: {}, userName: 'Old Persona', characterAvatar: 'hero.png' };
    file = path.join(directories.chats, 'hero', 'room.jsonl');
    cardFile = path.join(directories.characters, 'hero.png'); card();
    header = { user_name: 'Historical user', character_name: 'Historical character', create_date: 'historical-date', vendorHeader: { keep: [1, 2] }, chat_metadata: { integrity: 'keep-integrity', tainted: false, persona: 'new.png', vendor: { keep: true }, variables: { seen: 0, keep: 'local' } } };
    original = { name: 'Old character', is_user: false, is_system: false, mes: 'Old greeting', send_date: 'old-date', extra: { reasoning: 'old', opaque: true }, swipes: ['Old', 'Selected old'], swipe_id: 1, swipe_info: [{ extra: { old: true } }], gen_started: 'old', opaqueRow: true };
    writeChat(file, [header, original]);
});
afterEach(async () => {
    if (blocked) blocked.release();
    if (pending) await pending.catch(() => {});
    jest.restoreAllMocks(); clearGenerations(); fs.rmSync(root, { recursive: true, force: true });
});

describe.each([['Persona', refreshPersonaGreeting], ['character', refreshCharacterGreeting]])('%s greeting reconstruction and fences', (trigger, operation) => {
    function refresh(target = selection(), assertActive = () => {}, emit) { return operation(session, target, { assertActive, emit }); }

describe('source pristine Persona greeting reconstruction', () => {
    test('uses newly persisted Persona identity, recreates the whole main greeting and preserves opaque header/metadata/card fields', async () => {
        card('Hello {{user}}: {{persona}}');
        const cardBytes = fs.readFileSync(cardFile), other = path.join(path.dirname(file), 'unselected.jsonl');
        fs.copyFileSync(file, other); const otherBytes = fs.readFileSync(other);
        const result = await refresh(), [savedHeader, message] = stored();
        expect(result).toMatchObject({ refreshed: true, warnings: { macroStateChanges: { local: false, global: false } } });
        expect(savedHeader).toEqual(header);
        expect(message).toEqual({ name: 'Hero', is_user: false, is_system: false, send_date: expect.any(String), mes: 'Hello New Persona: New description', extra: {} });
        expect(message.send_date).not.toBe(original.send_date);
        expect(fs.readFileSync(cardFile)).toEqual(cardBytes); expect(fs.readFileSync(other)).toEqual(otherBytes);
        expect(result.chatRevision).toBe(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        expect(JSON.stringify(result)).not.toMatch(/never-return|private\.invalid/);
    });

    test.each(['', 'erase'])('selects the first alternate when the processed main greeting is empty (%s)', async main => {
        card(main, ['First {{user}}', 'Second {{user}}']);
        configure(settings => { settings.extension_settings.regex = [script('/erase/g', '')]; });
        await refresh(); const message = stored()[1];
        expect(message).toMatchObject({ mes: 'First New Persona', swipe_id: 0, swipes: ['First New Persona', 'Second New Persona'] });
        expect(message.swipe_info).toEqual(message.swipes.map(() => ({ send_date: message.send_date, extra: {} })));
        expect(message).not.toHaveProperty('gen_started'); expect(message).not.toHaveProperty('opaqueRow');
    });

    test.each([true, false])('engine=%s preserves source eager-field evaluation and global→preset→character regex across staged greetings', async engine => {
        card('greet {{user}} {{incvar::seen}} {{incglobalvar::seen}}', ['greet {{user}} {{incvar::seen}} {{incglobalvar::seen}}'], { regex_scripts: [script('/preset/g', 'scoped')] });
        header.chat_metadata.chat_id_hash = 927;
        writeChat(file, [header, original]);
        configure(settings => {
            settings.power_user.experimental_macro_engine = engine;
            settings.extension_settings.regex = [script('/greet/g', 'global'), script('/global/g', 'DISPLAY', { markdownOnly: true }), script('/global/g', 'PROMPT', { promptOnly: true })];
            settings.extension_settings.character_allowed_regex = ['hero.png'];
            settings.extension_settings.preset_allowed_regex = { openai: ['Owned'] };
            settings.oai_settings.extensions = { regex_scripts: [script('/global/g', 'preset')] };
        });
        const result = await refresh(), [savedHeader, message] = stored();
        // Legacy eagerly expands both raw card greetings before the requested
        // text and again for each of the three source regex replacements.
        const mainCount = engine ? 1 : 3, alternateCount = engine ? 2 : 12, finalCount = engine ? 2 : 18;
        expect(message.mes).toBe(`scoped New Persona ${mainCount} ${mainCount}`);
        expect(message.swipes).toEqual([`scoped New Persona ${mainCount} ${mainCount}`, `scoped New Persona ${alternateCount} ${alternateCount}`]);
        expect(message.swipe_id).toBe(0);
        expect(message.swipe_info).toEqual(message.swipes.map(() => ({ send_date: message.send_date, extra: {} })));
        expect(savedHeader).toEqual({ ...header, chat_metadata: { ...header.chat_metadata, variables: { seen: finalCount, keep: 'local' } } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ seen: finalCount, keep: 'global' });
        expect(result.warnings.macroStateChanges).toEqual({ local: true, global: true });
        expect(evaluationCalls).toBe(2);
    });

    test('retains real macro warnings and the source silent invalid-regex skip with the replacement greeting', async () => {
        card('Hello {{user}} {{space::invalid}}');
        configure(settings => { settings.extension_settings.regex = [script('/[/', 'invalid')]; });
        const result = await refresh();
        expect(result.warnings.macroWarnings.length).toBeGreaterThan(0);
        expect(stored()[1].extra.native_macro_warnings).toEqual(result.warnings.macroWarnings);
        expect(result.warnings.regexWarnings).toEqual([]);
        expect(stored()[1].mes).toContain('Hello New Persona');
    });

    test.each(['tainted true', 'tainted string', 'multiple rows', 'empty chat', 'user row', 'system row'].filter(condition => trigger === 'Persona' || condition !== 'empty chat'))('does not evaluate or rewrite %s', async condition => {
        card('{{incvar::seen}}{{incglobalvar::seen}}');
        const rows = [header, original];
        if (condition === 'tainted true') header.chat_metadata.tainted = true;
        if (condition === 'tainted string') header.chat_metadata.tainted = 'false';
        if (condition === 'multiple rows') rows.push({ is_user: true, mes: 'History' });
        if (condition === 'empty chat') rows.pop();
        if (condition === 'user row') original.is_user = true;
        if (condition === 'system row') original.is_system = true;
        writeChat(file, rows); const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await refresh()).refreshed).toBe(false);
        expect(evaluationCalls).toBe(0); expect(fs.readFileSync(file)).toEqual(transcript); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('does not replace an existing greeting when all processed greetings are empty', async () => {
        card('', ['']); const before = fs.readFileSync(file);
        expect((await refresh()).refreshed).toBe(false); expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native lifecycle listeners read the published Persona-expanded greeting and local effects', async () => {
        card('{{user}} {{incvar::seen}}'); const events = [], observed = [];
        await refresh(selection(), () => {}, async (event, args) => {
            events.push([event, args]);
            if (event !== 'character_edited') observed.push(stored());
        });
        const expected = [['message_received', [0, 'first_message']], ['character_message_rendered', [0, 'first_message']]];
        if (trigger === 'Persona') expected.unshift(['character_edited', [{ detail: { id: 'hero', character: expect.objectContaining({ name: 'Hero', avatar: 'hero.png' }) } }]]);
        expect(events).toEqual(expected);
        expect(stored()[1].mes).toBe('New Persona 1'); expect(stored()[0].chat_metadata.variables.seen).toBe(1);
        expect(observed).toEqual([stored(), stored()]);
    });
});

describe('awaited real-worker Persona greeting fences', () => {
    test.each(['owner', 'account', 'selection', 'session Persona', 'Persona avatar', 'Persona alias', 'Persona descriptor', 'macro settings', 'regex settings', 'transcript row', 'metadata', 'card', 'active generation', 'unknown generation'])('rejects late %s changes without publishing greeting or macro effects', async change => {
        card('Hello {{user}} {{incvar::seen}} {{incglobalvar::seen}}');
        const target = selection(), hold = suspend(); let live = true;
        pending = refresh(target, () => { if (!live) throw new Error('Owner cancelled'); });
        await hold.entered;
        if (change === 'owner') live = false;
        if (change === 'account') session.handle = 'different-account';
        if (change === 'selection') target.chatId = 'different-chat';
        if (change === 'session Persona') session.userName = 'In-memory switch';
        if (change === 'Persona avatar') configure(settings => { settings.user_avatar = 'old.png'; });
        if (change === 'Persona alias') configure(settings => { settings.username = 'Concurrent alias'; });
        if (change === 'Persona descriptor') configure(settings => { settings.power_user.persona_descriptions['new.png'].description = 'Concurrent description'; });
        if (change === 'macro settings') configure(settings => { settings.power_user.experimental_macro_engine = false; });
        if (change === 'regex settings') configure(settings => { settings.extension_settings.regex = [script('/Hello/g', 'Changed')]; });
        if (change === 'transcript row') writeChat(file, [header, original, { is_user: true, mes: 'Concurrent turn' }]);
        if (change === 'metadata') writeChat(file, [{ ...header, chat_metadata: { ...header.chat_metadata, tainted: true, vendor: 'newer' } }, original]);
        if (change === 'card') card('Replacement character greeting');
        if (change.endsWith('generation')) {
            const { record } = createGeneration({ handle: session.handle, characterId: 'hero', chatId: 'room', type: 'normal', clientRequestId: change, directories });
            if (change === 'unknown generation') fail(record, 'unknown', 'Unconfirmed outcome');
        }
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        hold.release();
        if (change === 'owner') await expect(pending).rejects.toThrow('Owner cancelled');
        else await expect(pending).rejects.toMatchObject({ status: 409, code: 'conflict', retryable: false });
        expect(fs.readFileSync(file)).toEqual(transcript); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(0);
    });

    test('preserves newer provider/private settings when publishing native global and local effects', async () => {
        card('{{user}} {{incvar::seen}} {{incglobalvar::seen}}'); const hold = suspend();
        pending = refresh(); await hold.entered;
        configure(settings => { settings.oai_settings.custom_url = 'https://new-private.invalid'; settings.privateTop = { keep: true }; });
        hold.release(); await pending;
        expect(stored()[1].mes).toBe('New Persona 1 1');
        expect(readSettings(directories)).toMatchObject({ privateTop: { keep: true }, oai_settings: { custom_url: 'https://new-private.invalid' }, extension_settings: { variables: { global: { seen: 1, keep: 'global' } } } });
    });

    test('a later alternate remains fenced without publishing the earlier main greeting effects', async () => {
        card('Main {{incvar::seen}}{{incglobalvar::seen}}', ['Alternate {{incvar::seen}}{{incglobalvar::seen}}']);
        let checks = 0;
        const hold = suspend();
        pending = refresh(selection(), () => {
            if (evaluationCalls === 2 && ++checks === 1) configure(settings => { settings.username = 'Changed during alternate'; });
        });
        await hold.entered; hold.release();
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(stored()).toEqual([header, original]);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(0);
    });

    test('a concurrent global-variable edit wins before either staged variable scope is published', async () => {
        card('{{incvar::seen}}{{incglobalvar::seen}}'); const hold = suspend();
        pending = refresh(); await hold.entered;
        configure(settings => { settings.extension_settings.variables.global = { seen: 90, concurrent: true }; });
        const settings = fs.readFileSync(path.join(root, 'settings.json'));
        hold.release();
        await expect(pending).rejects.toMatchObject({ code: 'conflict', retryable: false });
        expect(stored()).toEqual([header, original]); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('reports unknown without rollback/retry when transcript publication fails after global effects', async () => {
        card('{{incvar::seen}}{{incglobalvar::seen}}'); const before = fs.readFileSync(file), rename = fs.renameSync; let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file) { attempts++; throw Object.assign(new Error('Publication failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        await expect(refresh()).rejects.toMatchObject({ code: 'unknown', retryable: false, message: expect.stringContaining('Do not automatically retry') });
        expect(attempts).toBe(1); expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(1);
    });

    test.each(['metadata', 'rows'])('retains newer callback %s through later notifications and returns the current revision', async change => {
        card('{{user}} {{incvar::seen}} {{incglobalvar::seen}}'); const events = []; let newer;
        const result = await refresh(selection(), () => {}, async event => {
            events.push(event);
            if (event === 'message_received') {
                newer = stored();
                expect(newer[1].mes).toBe('New Persona 1 1');
                if (change === 'metadata') newer[0].chat_metadata = { ...newer[0].chat_metadata, tainted: true, vendor: 'from received hook' };
                else newer.push({ is_user: true, mes: 'From received hook' });
                writeChat(file, newer);
            }
            if (event === 'character_message_rendered') {
                expect(stored()).toEqual(newer);
                newer[1].mes = 'From rendered hook';
                writeChat(file, newer);
            }
        });
        expect(events).toEqual([...(trigger === 'Persona' ? ['character_edited'] : []), 'message_received', 'character_message_rendered']);
        expect(result.refreshed).toBe(true);
        expect(result.chatRevision).toBe(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
        expect(stored()).toEqual(newer);
        expect(stored()[0].chat_metadata.variables.seen).toBe(1);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(1);
    });

    test.each(['message_received', 'character_message_rendered'])('callback failure at %s retains publication and reports unknown without replay', async failedEvent => {
        card('{{user}} {{incvar::seen}} {{incglobalvar::seen}}'); const events = []; let published;
        await expect(refresh(selection(), () => {}, async event => {
            events.push(event);
            if (event === failedEvent) {
                published = stored();
                expect(published[1].mes).toBe('New Persona 1 1');
                throw new Error('Native callback failed');
            }
        })).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false, message: expect.stringContaining('Do not automatically retry') });
        expect(events).toEqual([...(trigger === 'Persona' ? ['character_edited'] : []), 'message_received', ...(failedEvent === 'character_message_rendered' ? ['character_message_rendered'] : [])]);
        expect(stored()).toEqual(published);
        expect(stored()[0].chat_metadata.variables.seen).toBe(1);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(1);
        expect(evaluationCalls).toBe(1);
    });

    test.each(['message_received', 'character_message_rendered'])('cancellation during %s retains publication and stops later notifications', async cancelledEvent => {
        card('{{user}} {{incvar::seen}} {{incglobalvar::seen}}');
        let live = true; const events = []; let published;
        await expect(refresh(selection(), () => { if (!live) throw new Error('Owner cancelled'); }, async event => {
            events.push(event);
            if (event === cancelledEvent) {
                published = stored(); await Promise.resolve(); live = false;
            }
        })).rejects.toMatchObject({ code: 'unknown', retryable: false, message: expect.stringContaining('Do not automatically retry') });
        expect(events).toEqual([...(trigger === 'Persona' ? ['character_edited'] : []), 'message_received', ...(cancelledEvent === 'character_message_rendered' ? ['character_message_rendered'] : [])]);
        expect(stored()).toEqual(published);
        expect(stored()[1].mes).toBe('New Persona 1 1');
        expect(stored()[0].chat_metadata.variables.seen).toBe(1);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(1);
        expect(evaluationCalls).toBe(1);
    });

    if (trigger === 'Persona') test.each(['user', 'system'])('retains acknowledged %s-row edit-hook variable effects without greeting replacement or render events', async role => {
        original[role === 'user' ? 'is_user' : 'is_system'] = true; writeChat(file, [header, original]);
        card('{{incvar::unpublishedGreeting}}{{incglobalvar::unpublishedGreeting}}');
        const events = [];
        const result = await refresh(selection(), () => {}, async (event, args) => {
            await Promise.resolve(); events.push(event);
            args[0].detail.character.first_mes = 'Not a history replacement';
            const before = { metadata: stored()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global };
            const after = { metadata: { ...before.metadata, variables: { ...before.metadata.variables, hook: 'local' } }, globals: { ...before.globals, hook: 'global' } };
            writeChat(file, [{ ...header, chat_metadata: after.metadata }, original]);
            configure(settings => { settings.extension_settings.variables.global = after.globals; });
            return { before, after, metadataSaved: true };
        });
        expect(events).toEqual(['character_edited']); expect(result.refreshed).toBe(false); expect(evaluationCalls).toBe(0);
        expect(stored()[1]).toEqual(original); expect(stored()[0].chat_metadata.variables.hook).toBe('local');
        expect(readSettings(directories).extension_settings.variables.global.hook).toBe('global');
        expect(result.chatRevision).toBe(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    });
    if (trigger === 'Persona') {
        test('uses acknowledged local/global CHARACTER_EDITED writes and shared mutable public card fields before greeting expansion', async () => {
            card('Before {{user}}', [], { api_key: 'private-card-key', vendor: { keep: true } });
            const beforeCard = fs.readFileSync(cardFile), events = [];
            const result = await refresh(selection(), () => {}, async (event, args) => {
                events.push(event);
                if (event !== 'character_edited') return;
                expect(JSON.stringify(args)).not.toContain('private-card-key');
                args[0].detail.character.name = 'Hook Hero';
                args[0].detail.character.first_mes = '{{setvar::native::kept}}Hook {{char}}/{{user}}/{{getvar::hook}}/{{getglobalvar::hook}}';
                const before = { metadata: stored()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global };
                const after = { metadata: { ...before.metadata, variables: { ...before.metadata.variables, hook: 'local-hook' } },
                    globals: { ...before.globals, hook: 'global-hook' } };
                writeChat(file, [{ ...header, chat_metadata: after.metadata }, original]);
                configure(settings => { settings.extension_settings.variables.global = after.globals; });
                return { before, after, metadataSaved: true };
            });
            expect(events).toEqual(['character_edited', 'message_received', 'character_message_rendered']);
            expect(result.refreshed).toBe(true);
            expect(stored()[1]).toMatchObject({ name: 'Hook Hero', mes: 'Hook Hook Hero/New Persona/local-hook/global-hook' });
            expect(stored()[0].chat_metadata.variables).toEqual({ seen: 0, keep: 'local', hook: 'local-hook', native: 'kept' });
            expect(readSettings(directories).extension_settings.variables.global).toEqual({ seen: 0, keep: 'global', hook: 'global-hook' });
            expect(fs.readFileSync(cardFile)).toEqual(beforeCard);
        });

        test('accepts acknowledged global-only effects without authorizing a transcript rewrite', async () => {
            card('{{getglobalvar::hook}}');
            const result = await refresh(selection(), () => {}, async event => {
                if (event !== 'character_edited') return;
                const metadata = stored()[0].chat_metadata, beforeGlobals = readSettings(directories).extension_settings.variables.global;
                const afterGlobals = { ...beforeGlobals, hook: 'from-hook' };
                configure(settings => { settings.extension_settings.variables.global = afterGlobals; });
                return { before: { metadata, globals: beforeGlobals }, after: { metadata, globals: afterGlobals } };
            });
            expect(result.refreshed).toBe(true); expect(stored()[1].mes).toBe('from-hook');
            expect(stored()[0].chat_metadata).toEqual(header.chat_metadata);
        });

        test.each(['forged before', 'unrelated metadata', 'unacknowledged local save', 'wrong transcript', 'wrong globals'])('rejects %s hook receipts without publishing a stale greeting', async fault => {
            card('{{incvar::seen}}{{incglobalvar::seen}}');
            await expect(refresh(selection(), () => {}, async event => {
                if (event !== 'character_edited') return;
                const before = { metadata: stored()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global };
                const after = structuredClone(before);
                after.metadata.variables.hook = 'saved';
                const saved = [{ ...header, chat_metadata: after.metadata }, original];
                if (fault === 'forged before') before.metadata.variables.keep = 'forged';
                if (fault === 'unrelated metadata') after.metadata.persona = 'old.png';
                if (fault === 'wrong transcript') saved.push({ is_user: true, mes: 'Newer history' });
                if (fault === 'wrong globals') after.globals.hook = 'not saved';
                writeChat(file, saved);
                return { before, after, metadataSaved: fault !== 'unacknowledged local save' };
            })).rejects.toMatchObject({ code: 'unknown', retryable: false });
            expect(stored()[1]).toEqual(original);
            expect(readSettings(directories).extension_settings.variables.global.seen).toBe(0);
            expect(evaluationCalls).toBe(0);
        });
    }

    if (trigger === 'Persona') test('a prepublication character-edited callback cannot overwrite newer history with the prepared greeting', async () => {
        card('{{incvar::seen}}{{incglobalvar::seen}}'); const events = [];
        const newer = [header, original, { is_user: true, mes: 'From edited hook' }];
        await expect(refresh(selection(), () => {}, async event => {
            events.push(event);
            writeChat(file, newer);
        })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(events).toEqual(['character_edited']);
        expect(stored()).toEqual(newer);
        expect(readSettings(directories).extension_settings.variables.global.seen).toBe(0);
        expect(evaluationCalls).toBe(0);
    });
});
});

describe('source raw-character empty and headerless greeting reconstruction', () => {
    function refresh(assertActive = () => {}, emit) { return refreshCharacterGreeting(session, selection(), { assertActive, emit }); }

    test.each(['metadata header', 'zero bytes', 'whitespace only', 'headerless assistant'])('refreshes a pristine %s transcript and saves a native metadata header', async shape => {
        if (shape === 'metadata header') writeChat(file, [header]);
        if (shape === 'zero bytes') fs.writeFileSync(file, '');
        if (shape === 'whitespace only') fs.writeFileSync(file, '\n \n');
        if (shape === 'headerless assistant') writeChat(file, [original]);
        card('Hello {{user}} {{incvar::seen}} {{incglobalvar::seen}}');
        const cardBytes = fs.readFileSync(cardFile), events = [];
        const result = await refresh(() => {}, async (event, args) => { events.push([event, args]); });
        const [savedHeader, message] = stored();
        expect(result).toMatchObject({ refreshed: true, warnings: { macroStateChanges: { local: true, global: true } } });
        expect(message).toMatchObject({ name: 'Hero', mes: 'Hello New Persona 1 1', is_user: false, is_system: false });
        expect(savedHeader).toEqual(shape === 'metadata header'
            ? { ...header, chat_metadata: { ...header.chat_metadata, variables: { seen: 1, keep: 'local' } } }
            : { user_name: 'unused', character_name: 'unused', chat_metadata: { variables: { seen: 1 } } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ seen: 1, keep: 'global' });
        expect(events).toEqual([['message_received', [0, 'first_message']], ['character_message_rendered', [0, 'first_message']]]);
        expect(fs.readFileSync(cardFile)).toEqual(cardBytes);
        expect(result.chatRevision).toBe(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    });

    test.each(['metadata header', 'zero bytes', 'headerless assistant'])('does not save staged macro effects or normalize %s when there is no computed greeting', async shape => {
        if (shape === 'metadata header') writeChat(file, [header]);
        if (shape === 'zero bytes') fs.writeFileSync(file, '');
        if (shape === 'headerless assistant') writeChat(file, [original]);
        card('{{incvar::seen}}{{incglobalvar::seen}}', ['']);
        configure(settings => { settings.extension_settings.regex = [script('/[0-9]+/g', '')]; });
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json')), events = [];
        const result = await refresh(() => {}, async event => { events.push(event); });
        expect(result).toMatchObject({ refreshed: false, warnings: { macroStateChanges: { local: false, global: false } } });
        expect(events).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('does not search past an empty first alternate to choose a later greeting', async () => {
        writeChat(file, [header]); card('', ['', 'Later nonempty greeting']);
        const transcript = fs.readFileSync(file);
        expect((await refresh()).refreshed).toBe(false);
        expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test.each(['legacy', 'v2', 'v3'])('leaves the imported %s card schema and embedded scripts byte-for-byte unchanged', async schema => {
        const data = { name: 'Raw Hero', first_mes: 'Hi {{user}}', alternate_greetings: ['Another'], extensions: { tavern_helper: { scripts: [{ enabled: true, content: 'throw new Error("Imported script executed")' }] }, opaque: { keep: true } } };
        const raw = schema === 'legacy' ? data : { spec: schema === 'v2' ? 'chara_card_v2' : 'chara_card_v3', spec_version: schema === 'v2' ? '2.0' : '3.0', data, opaqueEnvelope: { keep: true } };
        fs.writeFileSync(cardFile, writeCard(image, JSON.stringify(raw), { preserveSpec: true }));
        const cardBytes = fs.readFileSync(cardFile);
        expect((await refresh()).refreshed).toBe(true);
        expect(stored()[1]).toMatchObject({ name: 'Raw Hero', mes: 'Hi New Persona', swipes: ['Hi New Persona', 'Another'] });
        expect(fs.readFileSync(cardFile)).toEqual(cardBytes);
    });

    test.each(['invalid JSON', 'invalid UTF-8', 'invalid metadata', 'metadata message', 'misplaced metadata', 'nonmessage row'])('rejects %s without dropping corrupt transcript state', async shape => {
        if (shape === 'invalid JSON') fs.writeFileSync(file, '{');
        if (shape === 'invalid UTF-8') fs.writeFileSync(file, Buffer.from([0xff]));
        if (shape === 'invalid metadata') writeChat(file, [{ chat_metadata: null }]);
        if (shape === 'metadata message') writeChat(file, [{ chat_metadata: {}, mes: 'Not a valid header' }]);
        if (shape === 'misplaced metadata') writeChat(file, [original, { chat_metadata: {} }]);
        if (shape === 'nonmessage row') writeChat(file, [{ opaque: true }]);
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        await expect(refresh()).rejects.toMatchObject({ code: 'storage', retryable: false });
        expect(evaluationCalls).toBe(0);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('requires an explicitly named nongroup chat and never creates an implicit transcript', async () => {
        const transcript = fs.readFileSync(file);
        await expect(refreshCharacterGreeting(session, { characterId: 'hero' }, { assertActive() {} })).rejects.toMatchObject({ code: 'validation' });
        await expect(refreshCharacterGreeting(session, { ...selection(), groupId: 'group' }, { assertActive() {} })).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(evaluationCalls).toBe(0);
    });

    test('fences a headerless transcript changed during native evaluation without normalizing or publishing effects', async () => {
        writeChat(file, [original]); card('{{incvar::seen}}{{incglobalvar::seen}}');
        const hold = suspend(); pending = refresh(); await hold.entered;
        writeChat(file, [original, { is_user: true, mes: 'New turn' }]);
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        hold.release();
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('rejects a refreshed transcript above 8 MiB before events or staged variable publication', async () => {
        header.vendorHeader.padding = 'x'.repeat(8 * 1024 * 1024 - 4096);
        writeChat(file, [header, original]);
        card(`${'y'.repeat(8192)} {{incvar::seen}}{{incglobalvar::seen}}`);
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json')), events = [];
        await expect(refresh(() => {}, async event => { events.push(event); })).rejects.toMatchObject({ status: 413, code: 'validation', retryable: false });
        expect(events).toEqual([]);
        expect(fs.readFileSync(file).equals(transcript)).toBe(true);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

});
