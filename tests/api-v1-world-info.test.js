import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMap } from 'node:util/types';
import { afterEach, describe, expect, test } from '@jest/globals';
import { buildPrompt } from '../dist/src/headless/prompt.js';
import { readChat, writeChat } from '../dist/src/headless/session.js';
import { convertCharacterBook, WorldInfoTimedEffects } from '../dist/src/headless/world-info-runtime/compat/engine.js';

const roots = [];
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-world-info-'));
    roots.push(root);
    const worlds = path.join(root, 'worlds'); fs.mkdirSync(worlds);
    const session = { directories: { root, worlds }, userName: 'Reader', extensionSettings: {}, settings: {
        main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'gpt-4', openai_max_context: 4096, openai_max_tokens: 100, prompts: [{ identifier: 'main', content: 'Main' }], prompt_order: [{ character_id: 100001, order: ['main','worldInfoBefore','worldInfoAfter','dialogueExamples','chatHistory'].map(identifier => ({identifier, enabled:true})) }] },
        power_user: {}, world_info_settings: { world_info: { globalSelect: ['Book'] }, world_info_depth: 2 },
    } };
    const character = { name: 'Aria', description: 'Character description' };
    const chat = [{ chat_metadata: {} }, { name: 'Reader', is_user: true, mes: 'alpha beta' }];
    const entry = (uid, content, extra = {}) => ({ uid, content, key: ['alpha'], keysecondary: [], position: 0, order: 100, ...extra });
    const save = (entries, name = 'Book') => fs.writeFileSync(path.join(worlds, `${name}.json`), JSON.stringify({ entries: Object.fromEntries(entries.map(value => [value.uid, value])) }));
    const build = (options = {}) => buildPrompt(session, character, chat, { type:'normal', characterId:'Aria', chatId:'Chat', ...options });
    return { root, worlds, session, character, chat, entry, save, build };
}
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive:true, force:true })));
const contents = built => built.messages.map(message => message.content).join('\n');

describe('source-derived World Info execution', () => {
    test('WORLDINFO_FORCE_ACTIVATE replaces the whole selected entry without keys and cannot invent unselected entries', async () => {
        const f = fixture();
        f.save([f.entry(1, 'Selected original', { key: [] })]);
        f.save([f.entry(1, 'Unselected original', { key: [] })], 'Unselected');
        let resets = 0;
        const built = await f.build({
            onWorldInfoEntriesLoaded: (lores, externalActivations) => {
                const original = lores.globalLore[0];
                externalActivations.set('Book.1', { ...original, content: 'First forced replacement' });
                externalActivations.set('Book.1', { ...original, content: 'Final forced replacement', position: 1 });
                externalActivations.set('Book.99', { ...original, uid: 99, content: 'INVENTED UID' });
                externalActivations.set('Unselected.1', { ...original, world: 'Unselected', content: 'INVENTED BOOK' });
            },
            onWorldInfoExternalReset: () => { resets++; },
        });
        expect(contents(built)).toContain('Final forced replacement');
        expect(contents(built)).not.toMatch(/Selected original|First forced replacement|INVENTED/);
        expect(built.warnings.worldInfoActivated).toEqual(['Book:1']);
        expect(resets).toBe(1);
        expect(contents(await f.build())).not.toContain('Final forced replacement');
    });
    test('WORLDINFO_FORCE_ACTIVATE keeps source disable, trigger, character, timed and decorator gates ahead of force', async () => {
        const f = fixture();
        f.save([
            f.entry(1, 'Disabled source', { key: [], disable: true }),
            f.entry(2, 'Trigger source', { key: [], triggers: ['quiet'] }),
            f.entry(3, 'Character source', { key: [], characterFilter: { names: ['Other'], tags: [], isExclude: false } }),
            f.entry(4, 'Delay source', { key: [], delay: 5 }),
            f.entry(5, '@@dont_activate\nBlocked decorator source', { key: [] }),
            f.entry(6, 'Keyless source', { key: [] }),
            f.entry(7, '@@activate\nSource decorator wins', { key: [] }),
        ]);
        const built = await f.build({ onWorldInfoEntriesLoaded: (lores, externalActivations) => {
            for (const entry of lores.globalLore) externalActivations.set(`Book.${entry.uid}`, {
                ...entry, disable: false, triggers: [], characterFilter: undefined, delay: 0, decorators: [], content: `FORCED ${entry.uid}`,
            });
        } });
        expect(built.warnings.worldInfoActivated.sort()).toEqual(['Book:6', 'Book:7']);
        expect(contents(built)).toContain('FORCED 6');
        expect(contents(built)).toContain('Source decorator wins');
        expect(contents(built)).not.toMatch(/FORCED [1-5]|FORCED 7|Keyless source/);
    });
    test('WORLDINFO_FORCE_ACTIVATE cannot bypass saved cooldown or recursion exclusion', async () => {
        const f = fixture(); f.save([f.entry(1, 'Cooldown source', { cooldown: 3 })]);
        f.chat[0].chat_metadata = (await f.build()).macroEffects.metadata;
        f.chat.push({ name: 'Reader', is_user: true, mes: 'alpha' });
        const cooldown = await f.build({ onWorldInfoEntriesLoaded: (lores, externalActivations) => {
            externalActivations.set('Book.1', { ...lores.globalLore[0], cooldown: 0, content: 'FORCED COOLDOWN' });
        } });
        expect(cooldown.warnings.worldInfoActivated).toEqual([]);
        f.chat[0].chat_metadata = {};
        f.session.settings.world_info_settings.world_info_recursive = true;
        f.save([f.entry(1, 'Recursion seed'), f.entry(2, 'Excluded source', { key: [], excludeRecursion: true })]);
        const recursive = await f.build({ onWorldInfoScanDone: (data, externalActivations) => {
            if (data.state.loopCount === 1) {
                const entry = data.sortedEntries.find(row => row.uid === 2);
                externalActivations.set('Book.2', { ...entry, excludeRecursion: false, content: 'FORCED EXCLUDED' });
                data.state.next = 2;
            } else data.state.next = 0;
        } });
        expect(recursive.warnings.worldInfoActivated).toEqual(['Book:1']);
        expect(contents(recursive)).not.toContain('FORCED EXCLUDED');
    });
    test('WORLDINFO_FORCE_ACTIVATE scan callback map survives into the requested next loop', async () => {
        const f = fixture(); f.save([f.entry(1, 'Dormant source', { key: [] })]);
        const loops = [];
        const built = await f.build({ onWorldInfoScanDone: (data, externalActivations) => {
            loops.push(data.state.loopCount);
            if (data.state.loopCount === 1) {
                externalActivations.set('Book.1', { ...data.sortedEntries[0], content: 'Forced on second loop' });
                data.state.next = 2;
            } else data.state.next = 0;
        } });
        expect(loops).toEqual([1, 2]);
        expect(contents(built)).toContain('Forced on second loop');
        expect(built.warnings.worldInfoActivated).toEqual(['Book:1']);
    });
    test('WORLDINFO_FORCE_ACTIVATE reset reports disabled scans but not empty, preview or failed scans', async () => {
        const f = fixture();
        let loaded = 0, resets = 0;
        const options = {
            onWorldInfoEntriesLoaded: (lores, externalActivations) => {
                loaded++;
                for (const entry of lores.globalLore) externalActivations.set(`Book.${entry.uid}`, { ...entry, content: 'FORCED DISABLED' });
            },
            onWorldInfoExternalReset: () => { resets++; },
        };
        f.save([]);
        expect((await f.build(options)).warnings.worldInfoActivated).toEqual([]);
        expect(resets).toBe(0);
        f.save([f.entry(1, 'Disabled source', { disable: true })]);
        expect((await f.build({ ...options, preview: true })).warnings.worldInfoActivated).toEqual([]);
        expect(loaded).toBe(1); expect(resets).toBe(0);
        await expect(f.build({ ...options, onWorldInfoScanDone: () => { throw Error('force scan failure'); } })).rejects.toThrow('force scan failure');
        expect(resets).toBe(0);
        expect((await f.build(options)).warnings.worldInfoActivated).toEqual([]);
        expect(resets).toBe(1);
    });
    test('WORLDINFO_ENTRIES_LOADED awaits in-place edits to all four source arrays but ignores root replacement', async () => {
        const f = fixture();
        f.session.settings.world_info_settings.world_info_character_strategy = 0;
        for (const name of ['Book', 'Character', 'Chat', 'Persona']) f.save([
            f.entry(1, `${name} original`, { key: ['missing'] }),
            f.entry(2, `${name} removed`, { constant: true }),
        ], name);
        f.character.extensions = { world: 'Character' };
        f.chat[0].chat_metadata.world_info = 'Chat';
        f.session.settings.power_user.persona_description_lorebook = 'Persona';
        const before = structuredClone({ settings: f.session.settings, character: f.character, chat: f.chat });
        const files = Object.fromEntries(fs.readdirSync(f.worlds).map(name => [name, fs.readFileSync(path.join(f.worlds, name))]));
        let count = 0, release, entered;
        const waiting = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const pending = f.build({ onWorldInfoEntriesLoaded: async lores => {
            count++;
            entered();
            await gate;
            for (const key of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
                const entries = lores[key];
                entries[0].key.splice(0, entries[0].key.length, 'alpha');
                entries[0].content = `${entries[0].world} edited`;
                entries.splice(1, 1, { ...entries[0], uid: 3, order: 200, content: `${entries[0].world} added` });
                lores[key] = [{ ...entries[0], uid: 4, constant: true, content: 'ROOT REPLACEMENT MUST NOT SCAN' }];
            }
        } });
        await waiting;
        release();
        const built = await pending, text = contents(built);
        expect(count).toBe(1);
        for (const name of ['Book', 'Character', 'Chat', 'Persona']) {
            expect(text).toContain(`${name} edited`);
            expect(text).toContain(`${name} added`);
            expect(text).not.toContain(`${name} original`);
            expect(text).not.toContain(`${name} removed`);
        }
        expect(text).not.toContain('ROOT REPLACEMENT');
        expect(built.warnings.worldInfoActivated).toEqual(['Chat:3', 'Chat:1', 'Persona:3', 'Persona:1', 'Book:3', 'Character:3', 'Book:1', 'Character:1']);
        expect({ settings: f.session.settings, character: f.character, chat: f.chat }).toEqual(before);
        for (const [name, bytes] of Object.entries(files)) expect(fs.readFileSync(path.join(f.worlds, name))).toEqual(bytes);
    });
    test('WORLDINFO_ENTRIES_LOADED preview suppresses callbacks and leaves actual generation editable', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved lore')]);
        let count = 0;
        const onWorldInfoEntriesLoaded = lores => { count++; lores.globalLore[0].content = 'Actual edited lore'; };
        expect(contents(await f.build({ preview: true, onWorldInfoEntriesLoaded }))).toContain('Saved lore');
        expect(count).toBe(0);
        expect(contents(await f.build({ onWorldInfoEntriesLoaded }))).toContain('Actual edited lore');
        expect(count).toBe(1);
        expect(contents(await f.build())).toContain('Saved lore');
    });
    test('WORLDINFO_ENTRIES_LOADED cancellation drains a suspended callback without effects or replay', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved lore')]);
        const controller = new AbortController();
        let entered, release;
        const waiting = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const pending = f.build({ worldInfoSignal: controller.signal, onWorldInfoEntriesLoaded: async lores => {
            entered(); await gate;
            lores.globalLore[0].content = '{{setvar::cancelled_lore::bad}}{{setglobalvar::cancelled_lore::bad}}Late lore';
        } });
        const stopped = expect(pending).rejects.toThrow(/abort|cancel|stop/i);
        await waiting;
        controller.abort();
        await stopped;
        release();
        const next = await f.build();
        expect(contents(next)).toContain('Saved lore');
        expect(contents(next)).not.toContain('Late lore');
        expect(next.macroEffects.metadata.variables ?? {}).not.toHaveProperty('cancelled_lore');
        expect(f.chat[0].chat_metadata.variables).toBeUndefined();
        expect(f.session.extensionSettings.variables).toBeUndefined();
    });
    test('WORLDINFO_ENTRIES_LOADED rejects reentrant prompt evaluation visibly instead of deadlocking', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved lore')]);
        let rejected = false;
        const built = await f.build({ onWorldInfoEntriesLoaded: async lores => {
            await expect(f.build()).rejects.toThrow(/reentran|callback|already|nested|progress/i);
            rejected = true;
            lores.globalLore[0].content = 'Outer generation remains usable';
        } });
        expect(rejected).toBe(true);
        expect(contents(built)).toContain('Outer generation remains usable');
    });
    test('WORLDINFO_SCAN_DONE shares entries across its graph and applies original Map clear, edits and additions, not root replacement', async () => {
        const f = fixture();
        f.save([f.entry(1, 'Original retained lore'), f.entry(2, 'Removed lore'), f.entry(3, 'Dormant lore', { key: ['missing'] })]);
        let count = 0;
        const built = await f.build({ onWorldInfoScanDone: async args => {
            count++;
            await Promise.resolve();
            expect(isMap(args.activated.entries)).toBe(true);
            const retained = args.activated.entries.get('Book.1');
            const dormant = args.sortedEntries.find(entry => entry.uid === 3);
            expect(args.sortedEntries.find(entry => entry.uid === 1)).toBe(retained);
            expect(args.new.all.find(entry => entry.uid === 1)).toBe(retained);
            expect(args.new.successful.find(entry => entry.uid === 1)).toBe(retained);
            args.activated.entries.clear();
            retained.content = 'Changed retained lore';
            dormant.content = 'Listener added lore';
            args.activated.entries.set('Book.1', retained);
            args.activated.entries.set('Book.3', dormant);
            args.activated.entries = new Map([['Book.99', { ...retained, uid: 99, content: 'REPLACEMENT MAP MUST NOT WIN' }]]);
        } });
        expect(count).toBe(1);
        expect(contents(built)).toContain('Changed retained lore');
        expect(contents(built)).toContain('Listener added lore');
        expect(contents(built)).not.toMatch(/Original retained lore|Removed lore|Dormant lore|REPLACEMENT MAP/);
        expect(built.warnings.worldInfoActivated).toEqual(['Book:1', 'Book:3']);
    });
    test('WORLDINFO_SCAN_DONE keeps source arrays after replacement and numeric state.next schedules another scan', async () => {
        const f = fixture(); f.save([f.entry(1, 'Seed lore')]);
        const states = [];
        const built = await f.build({ onWorldInfoScanDone: args => {
            states.push([args.state.current, args.state.loopCount]);
            if (args.state.loopCount === 1) {
                expect(args.state.next).toBe(0);
                const seed = args.new.all[0];
                seed.content = 'Seed edited through original new array';
                const added = { ...seed, uid: 2, hash: seed.hash + 1, content: 'Added through original sorted array' };
                args.sortedEntries.splice(0, args.sortedEntries.length, added);
                args.sortedEntries = [{ ...added, uid: 99, content: 'REPLACEMENT ARRAY MUST NOT SCAN' }];
                args.new.all = [];
                args.new.successful = [];
                args.state.current = 999;
                args.state.loopCount = 999;
                args.state.next = 2;
            } else {
                expect(args.sortedEntries.map(entry => entry.uid)).toEqual([2]);
                expect(args.new.all[0]).toBe(args.sortedEntries[0]);
                expect(args.new.successful[0]).toBe(args.activated.entries.get('Book.2'));
                args.state.next = 0;
            }
        } });
        expect(states).toEqual([[1, 1], [2, 2]]);
        expect(contents(built)).toContain('Seed edited through original new array');
        expect(contents(built)).toContain('Added through original sorted array');
        expect(contents(built)).not.toContain('REPLACEMENT ARRAY');
        expect(built.warnings.worldInfoActivated).toEqual(['Book:1', 'Book:2']);
    });
    test.each([
        ['lowered budget', 0, false, false],
        ['overflowed budget', 4096, true, false],
        ['available budget', 4096, false, true],
    ])('WORLDINFO_SCAN_DONE %s controls admission on the next scan', async (_name, current, overflowed, admitted) => {
        const f = fixture();
        f.session.settings.world_info_settings.world_info_budget = 100;
        f.save([f.entry(1, 'Budget seed'), f.entry(2, 'Next scan budget candidate', { disable: true })]);
        let count = 0;
        const built = await f.build({ onWorldInfoScanDone: args => {
            count++;
            if (args.state.loopCount === 1) {
                args.sortedEntries.find(entry => entry.uid === 2).disable = false;
                args.budget.current = current;
                args.budget.overflowed = overflowed;
                args.state.next = 2;
            } else {
                expect(args.state.current).toBe(2);
                expect(args.budget.current).toBe(current);
                args.state.next = 0;
            }
        } });
        expect(count).toBe(2);
        expect(contents(built).includes('Next scan budget candidate')).toBe(admitted);
        expect(built.warnings.worldInfoActivated).toEqual(admitted ? ['Book:1', 'Book:2'] : ['Book:1']);
    });
    test('WORLDINFO_SCAN_DONE exposes synchronous real timed effects while keeping changes in proposed metadata only', async () => {
        const f = fixture();
        f.chat[0].chat_metadata.vendor = { retained: true };
        f.save([
            f.entry(1, 'Timed activated lore', { sticky: 3, cooldown: 4 }),
            f.entry(2, 'Disabled timed lore', { disable: true, sticky: 5, cooldown: 6 }),
            f.entry(3, 'Delayed lore', { delay: 2 }),
        ]);
        const before = structuredClone({ settings: f.session.settings, character: f.character, chat: f.chat });
        const file = path.join(f.worlds, 'Book.json'), bytes = fs.readFileSync(file);
        const built = await f.build({ onWorldInfoScanDone: args => {
            const effects = args.timedEffects;
            expect(effects).toBeInstanceOf(WorldInfoTimedEffects);
            const active = args.sortedEntries.find(entry => entry.uid === 1);
            const disabled = args.sortedEntries.find(entry => entry.uid === 2);
            const delayed = args.sortedEntries.find(entry => entry.uid === 3);
            expect(effects.isEffectActive('delay', delayed)).toBe(true);
            expect(effects.setTimedEffect('sticky', active, true)).toBeUndefined();
            const sticky = effects.getEffectMetadata('sticky', active);
            expect(sticky.end - sticky.start).toBe(3);
            sticky.vendor = { retained: 'listener metadata' };
            sticky.protected = true;
            effects.setTimedEffect('cooldown', active, true);
            expect(effects.getEffectMetadata('cooldown', active).end - sticky.start).toBe(4);
            effects.setTimedEffect('cooldown', active, false);
            expect(effects.getEffectMetadata('cooldown', active)).toBeUndefined();
            effects.setTimedEffects([disabled]);
            effects.getEffectMetadata('sticky', disabled).protected = true;
            effects.getEffectMetadata('cooldown', disabled).protected = true;
            effects.checkTimedEffects();
            expect(effects.isEffectActive('sticky', disabled)).toBe(true);
            expect(effects.isEffectActive('cooldown', disabled)).toBe(true);
            effects.cleanUp();
            expect(effects.isEffectActive('sticky', disabled)).toBe(false);
            expect(effects.isEffectActive('cooldown', disabled)).toBe(false);
            expect(effects.isEffectActive('delay', delayed)).toBe(false);
            expect(effects.getEffectMetadata('sticky', active)).toBe(sticky);
            args.timedEffects = {};
        } });
        expect(contents(built)).toContain('Timed activated lore');
        expect(contents(built)).not.toMatch(/Disabled timed lore|Delayed lore/);
        expect(built.macroEffects.localDirty).toBe(true);
        expect(built.macroEffects.metadata).toMatchObject({
            vendor: { retained: true },
            timedWorldInfo: {
                sticky: { 'Book.1': { vendor: { retained: 'listener metadata' }, protected: true }, 'Book.2': { protected: true } },
                cooldown: { 'Book.1': { protected: false }, 'Book.2': { protected: true } },
            },
        });
        expect({ settings: f.session.settings, character: f.character, chat: f.chat }).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });
    test('WORLDINFO_ENTRIES_LOADED completes before WORLDINFO_SCAN_DONE and previews suppress both', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved lore', { key: ['missing'] })]);
        const events = [];
        const options = {
            onWorldInfoEntriesLoaded: async lores => {
                await Promise.resolve();
                lores.globalLore[0].key = ['alpha'];
                lores.globalLore[0].content = 'Loaded callback lore';
                events.push('loaded');
            },
            onWorldInfoScanDone: args => {
                events.push(`scan:${args.state.loopCount}`);
                expect(args.activated.entries.get('Book.1').content).toBe('Loaded callback lore');
                args.activated.entries.get('Book.1').content = 'Scan callback lore';
            },
        };
        expect(contents(await f.build({ ...options, preview: true }))).not.toMatch(/Loaded callback lore|Scan callback lore/);
        expect(events).toEqual([]);
        expect(contents(await f.build(options))).toContain('Scan callback lore');
        expect(events).toEqual(['loaded', 'scan:1']);
        expect(contents(await f.build())).not.toContain('Scan callback lore');
    });
    test('WORLDINFO_SCAN_DONE cancellation fences a suspended listener from a later job and its metadata', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved scan lore', { sticky: 3 })]);
        const controller = new AbortController();
        let entered, release, resumed;
        const waiting = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const finished = new Promise(resolve => { resumed = resolve; });
        const pending = f.build({ worldInfoSignal: controller.signal, onWorldInfoScanDone: async args => {
            const effects = args.timedEffects;
            entered(); await gate;
            try {
                const entry = args.sortedEntries[0];
                entry.content = 'Cancelled late scan lore';
                args.activated.entries.clear();
                effects.setTimedEffect('sticky', entry, true);
                effects.getEffectMetadata('sticky', entry).cancelled = true;
            } finally { resumed(); }
        } });
        const stopped = expect(pending).rejects.toThrow(/abort|cancel|stop/i);
        await waiting;
        controller.abort();
        await stopped;
        const next = await f.build();
        expect(contents(next)).toContain('Saved scan lore');
        release();
        await finished;
        const last = await f.build();
        expect(contents(last)).toContain('Saved scan lore');
        expect(contents(last)).not.toContain('Cancelled late scan lore');
        expect(next.macroEffects.metadata.timedWorldInfo.sticky['Book.1']).not.toHaveProperty('cancelled');
        expect(last.macroEffects.metadata.timedWorldInfo.sticky['Book.1']).not.toHaveProperty('cancelled');
        expect(f.chat[0].chat_metadata.timedWorldInfo).toBeUndefined();
    });
    test.each([false, true])('WORLDINFO_SCAN_DONE forced loops share the 32 callback bound with loaded=%s and leave the next job usable', async loaded => {
        const f = fixture(); f.save([f.entry(1, 'Bounded scan lore')]);
        let scans = 0, loads = 0;
        await expect(f.build({
            ...(loaded ? { onWorldInfoEntriesLoaded: () => { loads++; } } : {}),
            onWorldInfoScanDone: args => { scans++; args.state.next = 2; },
        })).rejects.toMatchObject({ status: 422, code: 'validation', message: expect.stringMatching(/callback.*(?:limit|exceed)|limit.*callback/i) });
        expect(loads).toBe(loaded ? 1 : 0);
        expect(scans).toBe(loaded ? 31 : 32);
        expect(contents(await f.build())).toContain('Bounded scan lore');
    });
    test('WORLD_INFO_ACTIVATED awaits loaded and scan completion, freezes assembled prompt strings and preserves original Set membership', async () => {
        const f = fixture(); f.save([f.entry(1, 'Original lore'), f.entry(2, 'Second lore')]);
        const bytes = fs.readFileSync(path.join(f.worlds, 'Book.json'));
        const events = [];
        let entered, release, settled = false;
        const waiting = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const pending = f.build({
            onWorldInfoEntriesLoaded: async lores => {
                await Promise.resolve();
                lores.globalLore[0].content = 'Loaded lore';
                events.push('loaded');
            },
            onWorldInfoScanDone: async scan => {
                expect(events).toEqual(['loaded']);
                await Promise.resolve();
                scan.activated.entries.get('Book.1').content = 'Assembled scan lore';
                events.push('scan');
            },
            onWorldInfoActivated: async entries => {
                expect(events).toEqual(['loaded', 'scan']);
                expect(entries.map(entry => entry.uid)).toEqual([1, 2]);
                expect(entries[0].content).toBe('Assembled scan lore');
                entered(); await gate;
                entries[0].content = '{{setvar::late_activation::bad}}Late activation edit';
                entries.splice(1, 1);
                entries.push({ ...entries[0], uid: 99, content: 'Late array addition' });
                events.push('activated');
            },
        }).then(built => { settled = true; events.push('result'); return built; });
        await waiting;
        expect(settled).toBe(false);
        release();
        const built = await pending;
        expect(events).toEqual(['loaded', 'scan', 'activated', 'result']);
        expect(contents(built)).toContain('Assembled scan lore');
        expect(contents(built)).toContain('Second lore');
        expect(contents(built)).not.toMatch(/Original lore|Loaded lore|Late activation edit|Late array addition/);
        expect(built.warnings.worldInfoActivated).toEqual(['Book:1', 'Book:2']);
        expect(built.macroEffects.metadata.variables ?? {}).not.toHaveProperty('late_activation');
        expect(fs.readFileSync(path.join(f.worlds, 'Book.json'))).toEqual(bytes);
        expect(contents(await f.build())).toContain('Original lore');
    });
    test('WORLD_INFO_ACTIVATED emits only for nonempty actual activation and never for previews', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved activated lore', { key: ['missing'] })]);
        const calls = [];
        const onWorldInfoActivated = entries => { calls.push(entries.map(entry => entry.uid)); };
        const empty = await f.build({ onWorldInfoActivated });
        expect(empty.warnings.worldInfoActivated).toEqual([]);
        expect(calls).toEqual([]);
        f.save([f.entry(1, 'Saved activated lore')]);
        expect(contents(await f.build({ preview: true, onWorldInfoActivated }))).toContain('Saved activated lore');
        expect(calls).toEqual([]);
        expect(contents(await f.build({ onWorldInfoActivated }))).toContain('Saved activated lore');
        expect(calls).toEqual([[1]]);
    });
    test('WORLD_INFO_ACTIVATED async failure rejects the result and leaves the next job unmodified', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved activated lore')]);
        await expect(f.build({ onWorldInfoActivated: async entries => {
            await Promise.resolve();
            entries[0].content = 'Failed activation edit';
            throw Error('activation listener failed asynchronously');
        } })).rejects.toThrow(/activation listener failed asynchronously/);
        const next = await f.build();
        expect(contents(next)).toContain('Saved activated lore');
        expect(contents(next)).not.toContain('Failed activation edit');
        expect(next.warnings.worldInfoActivated).toEqual(['Book:1']);
    });
    test('WORLD_INFO_ACTIVATED rejects reentrant builds without deadlocking or rebuilding the outer prompt', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved activated lore')]);
        let rejected = false;
        const built = await f.build({ onWorldInfoActivated: async entries => {
            await expect(f.build()).rejects.toThrow(/reentran|callback|already|nested|progress/i);
            rejected = true;
            entries[0].content = 'Reentrant late edit';
        } });
        expect(rejected).toBe(true);
        expect(contents(built)).toContain('Saved activated lore');
        expect(contents(built)).not.toContain('Reentrant late edit');
        expect(contents(await f.build())).toContain('Saved activated lore');
    });
    test('WORLD_INFO_ACTIVATED cancellation fences suspended entry and array edits from the next job', async () => {
        const f = fixture(); f.save([f.entry(1, 'Saved activated lore', { sticky: 3 })]);
        const controller = new AbortController();
        let entered, release, resumed;
        const waiting = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const finished = new Promise(resolve => { resumed = resolve; });
        const pending = f.build({ worldInfoSignal: controller.signal, onWorldInfoActivated: async entries => {
            entered(); await gate;
            try {
                entries[0].content = '{{setvar::cancelled_activation::bad}}{{setglobalvar::cancelled_activation::bad}}Cancelled activation lore';
                entries.splice(0, entries.length, { ...entries[0], uid: 99, content: 'Cancelled array replacement' });
            } finally { resumed(); }
        } });
        const stopped = expect(pending).rejects.toThrow(/abort|cancel|stop/i);
        await waiting; controller.abort(); await stopped;
        const next = await f.build();
        release(); await finished;
        const last = await f.build();
        for (const built of [next, last]) {
            expect(contents(built)).toContain('Saved activated lore');
            expect(contents(built)).not.toMatch(/Cancelled activation lore|Cancelled array replacement/);
            expect(built.warnings.worldInfoActivated).toEqual(['Book:1']);
            expect(built.macroEffects.metadata.variables ?? {}).not.toHaveProperty('cancelled_activation');
        }
        expect(f.chat[0].chat_metadata.timedWorldInfo).toBeUndefined();
        expect(f.chat[0].chat_metadata.variables).toBeUndefined();
        expect(f.session.extensionSettings.variables).toBeUndefined();
    });
    test.each([
        ['openai', 'gpt-4', 9, false],
        ['openai', 'gpt-4', 10, true],
        ['custom', 'mistral', 9, true],
    ])('World Info %s %s uses real source counts at cap=%s, including the equality rejection', async (source, model, cap, admitted) => {
        const f = fixture();
        Object.assign(f.session.settings.oai_settings, { chat_completion_source: source, custom_model: model, openai_model: model });
        Object.assign(f.session.settings.world_info_settings, { world_info_budget: 100, world_info_budget_cap: cap });
        f.save([f.entry(1, 'Hello world')]);
        const result = await f.build({ preview: true });
        expect(result.warnings.worldInfoActivated).toEqual(admitted ? ['Book:1'] : []);
        expect(contents(result).includes('Hello world')).toBe(admitted);
    });
    test('World Info overflow retains later ignore-budget entries but does not admit normal entries', async () => {
        const f = fixture();
        Object.assign(f.session.settings.world_info_settings, { world_info_budget_cap: 8, world_info_overflow_alert: true });
        f.save([
            f.entry(1, 'Hello world', { order: 300 }),
            f.entry(2, 'Budget exempt lore', { order: 200, ignoreBudget: true }),
            f.entry(3, 'Skipped normal lore', { order: 100 }),
        ]);
        const built = await f.build();
        expect(built.warnings.worldInfoActivated).toEqual(['Book:2']);
        expect(contents(built)).toContain('Budget exempt lore');
        expect(contents(built)).not.toMatch(/Hello world|Skipped normal lore/);
    });
    test.each([true, false, null, undefined])('embedded conversion preserves the source ignore_budget=%s and original card aliases', ignoreBudget => {
        const extensions = { ignore_budget: ignoreBudget, vendor: 'opaque' };
        const book = { entries: [{ keys: ['alpha'], content: 'Embedded', enabled: true, extensions }] };
        const converted = convertCharacterBook(book);
        expect(converted.entries[0].ignoreBudget).toBe(ignoreBudget ?? false);
        expect(converted.originalData).toBe(book);
        expect(book.entries[0].id).toBe(0);
        expect(converted.entries[0].extensions).toBe(extensions);
        expect(converted.entries[0].key).toBe(book.entries[0].keys);
    });
    test('embedded special and duplicate IDs reach prompt assembly without changing object prototypes or the source card', async () => {
        const f = fixture();
        f.session.settings.world_info_settings.world_info.globalSelect = [];
        f.character.character_book = { entries: [
            { id: '__proto__', keys: ['alpha'], content: 'Prototype lore', enabled: true, position: 'before_char', insertion_order: 100 },
            { id: 'constructor', keys: ['alpha'], content: 'Constructor lore', enabled: true, position: 'before_char', insertion_order: 90 },
            { id: 8, keys: ['alpha'], content: 'Replaced duplicate', enabled: true, position: 'before_char', insertion_order: 80 },
            { id: 8, keys: ['alpha'], content: 'Last duplicate', enabled: true, position: 'before_char', insertion_order: 80 },
        ] };
        const original = structuredClone(f.character.character_book);
        const converted = convertCharacterBook(structuredClone(original));
        expect(Object.getPrototypeOf(converted.entries)).toBe(Object.prototype);
        expect(Object.hasOwn(converted.entries, '__proto__')).toBe(true);
        expect(Object.hasOwn(converted.entries, 'constructor')).toBe(true);
        const built = await f.build();
        expect(built.warnings.worldInfoActivated.sort()).toEqual(['__embedded__:Aria:8', '__embedded__:Aria:__proto__', '__embedded__:Aria:constructor']);
        expect(contents(built)).toContain('Prototype lore');
        expect(contents(built)).toContain('Constructor lore');
        expect(contents(built)).toContain('Last duplicate');
        expect(contents(built)).not.toContain('Replaced duplicate');
        expect(f.character.character_book).toEqual(original);
        expect({}.content).toBeUndefined();
    });
    test('request injection scan includes only explicitly scannable prompt values', async () => {
        const f = fixture(); f.chat[1].mes = 'No keyword in history';
        f.save([f.entry(1, 'Lore activated by injection')]);
        const prompt = { value: 'alpha', position: -1, depth: 0, role: 0, scan: true };
        const scanned = await f.build({ extensionPrompts: { request: prompt } });
        expect(contents(scanned)).toContain('Lore activated by injection');
        expect(contents(await f.build({ extensionPrompts: { request: { ...prompt, scan: false } } }))).not.toContain('Lore activated by injection');
    });
    test('embedded lore follows the selected group character', async () => {
        const f = fixture();
        f.session.settings.world_info_settings.world_info.globalSelect = [];
        f.character.name = 'Bob';
        f.character.character_book = { entries: [{ id: 7, keys: ['alpha'], content: 'Bob lore', enabled: true, position: 'before_char', insertion_order: 10 }] };
        const groupContext = {
            group: { id: 'group', members: ['Aria.png', 'Bob.png'], disabled_members: [], generation_mode: 0 },
            characters: [{ name: 'Aria', avatar: 'Aria.png', data: { name: 'Aria' } }, { ...f.character, avatar: 'Bob.png', data: f.character }],
            characterIndex: 1,
        };
        const built = await f.build({ characterId: 'Bob', groupContext });
        expect(built.warnings.worldInfoActivated).toContain('__embedded__:Bob:7');
        expect(contents(built)).toContain('Bob lore');
    });
    test('group lore character and tag filters use the selected speaker', async () => {
        const f = fixture();
        f.character.name = 'Bob';
        f.session.settings.tag_map = { 'Aria.png': ['aria-tag'], 'Bob.png': ['bob-tag'] };
        f.save([
            f.entry(1, 'Bob tag', { characterFilter: { names: [], tags: ['bob-tag'], isExclude: false } }),
            f.entry(2, 'Aria tag', { characterFilter: { names: [], tags: ['aria-tag'], isExclude: false } }),
            f.entry(3, 'Bob name', { characterFilter: { names: ['Bob'], tags: [], isExclude: false } }),
        ]);
        const groupContext = {
            group: { id: 'group', members: ['Aria.png', 'Bob.png'], disabled_members: [], generation_mode: 0 },
            characters: [{ name: 'Aria', avatar: 'Aria.png', data: { name: 'Aria' } }, { ...f.character, avatar: 'Bob.png', data: f.character }],
            characterIndex: 1,
        };
        const built = await f.build({ characterId: 'Bob', groupContext });
        expect(built.warnings.worldInfoActivated.sort()).toEqual(['Book:1', 'Book:3']);
    });
    test('group lore loads books bound to the selected speaker', async () => {
        const f = fixture();
        f.character.name = 'Bob';
        f.session.settings.world_info_settings.world_info.globalSelect = [];
        f.session.settings.world_info_settings.world_info.charLore = [{ name: 'Bob', extraBooks: ['BobBook'] }];
        f.save([f.entry(1, 'Bob bound lore')], 'BobBook');
        const groupContext = {
            group: { id: 'group', members: ['Aria.png', 'Bob.png'], disabled_members: [], generation_mode: 0 },
            characters: [{ name: 'Aria', avatar: 'Aria.png', data: { name: 'Aria' } }, { ...f.character, avatar: 'Bob.png', data: f.character }],
            characterIndex: 1,
        };
        const built = await f.build({ characterId: 'Bob', groupContext });
        expect(built.warnings.worldInfoActivated).toContain('BobBook:1');
    });
    test('constant, disabled, trigger, decorator and secondary-key logic are evaluated by upstream', async () => {
        const f = fixture();
        f.save([
            f.entry(1,'constant',{key:[],constant:true}), f.entry(2,'disabled',{disable:true}),
            f.entry(3,'trigger',{triggers:['quiet']}), f.entry(4,'@@activate\nforced',{key:['missing']}),
            f.entry(5,'@@dont_activate\nnever',{constant:true}),
            f.entry(6,'any',{selective:true,keysecondary:['beta','missing'],selectiveLogic:0}),
            f.entry(7,'not-all',{selective:true,keysecondary:['beta','missing'],selectiveLogic:1}),
            f.entry(8,'not-any',{selective:true,keysecondary:['missing'],selectiveLogic:2}),
            f.entry(9,'all',{selective:true,keysecondary:['alpha','beta'],selectiveLogic:3}),
            f.entry(10,'fail-all',{selective:true,keysecondary:['missing','beta'],selectiveLogic:3}),
        ]);
        expect((await f.build()).warnings.worldInfoActivated.sort()).toEqual([1,4,6,7,8,9].map(id=>'Book:'+id));
    });
    test('per-entry regex, case, whole words, depth and global field scanning are preserved', async () => {
        const f = fixture(); f.chat[1].mes='Alpha alphabet';
        f.save([f.entry(1,'regex',{key:['/Alph[a-z]+/']}),f.entry(2,'case',{key:['ALPHA'],caseSensitive:true}),f.entry(3,'boundary',{key:['alph'],matchWholeWords:true}),f.entry(4,'field',{key:['Character description'],matchCharacterDescription:true}),f.entry(5,'depth-zero',{scanDepth:0})]);
        expect((await f.build()).warnings.worldInfoActivated.sort()).toEqual(['Book:1','Book:4']);
    });
    test('recursion, delayed levels, exclusions and minimum activation depth use actual scanner buffers', async () => {
        const f=fixture(); f.session.settings.world_info_settings.world_info_recursive=true;
        f.save([f.entry(1,'unlocks second'), f.entry(2,'third',{key:['second'],delayUntilRecursion:1}), f.entry(3,'excluded',{key:['second'],excludeRecursion:true})]);
        expect((await f.build()).warnings.worldInfoActivated).toEqual(['Book:1','Book:2']);
        f.session.settings.world_info_settings.world_info_recursive=false;
        f.session.settings.world_info_settings.world_info_depth=1;
        f.session.settings.world_info_settings.world_info_min_activations=1;
        f.chat.splice(1,0,{name:'Aria',is_user:false,mes:'older-key'});
        f.save([f.entry(8,'older',{key:['older-key']})]);
        expect((await f.build()).warnings.worldInfoActivated).toEqual(['Book:8']);
    });
    test('inclusion-group priority and scoring choose actual upstream winners', async () => {
        const f=fixture();
        f.session.settings.world_info_settings.world_info_use_group_scoring=true;
        f.save([f.entry(1,'weak',{group:'scoring',key:['alpha']}),f.entry(2,'strong',{group:'scoring',key:['alpha','beta']}),f.entry(3,'loser',{group:'priority',order:50}),f.entry(4,'winner',{group:'priority',order:200,groupOverride:true})]);
        expect((await f.build()).warnings.worldInfoActivated.sort()).toEqual(['Book:2','Book:4']);
    });
    test('chat/persona/character/global and embedded books follow upstream selection and de-duplication', async () => {
        const f=fixture();
        for(const name of ['Book','Chat','Persona','Character','Aux']) f.save([f.entry(1,name,{constant:true})],name);
        f.chat[0].chat_metadata.world_info='Chat';
        f.session.settings.power_user.persona_description_lorebook='Persona';
        f.character.extensions={world:'Character'};
        f.session.settings.world_info_settings.world_info.charLore=[{name:'Aria',extraBooks:['Aux','Book','Chat','Persona']}];
        expect((await f.build()).warnings.worldInfoActivated).toEqual(['Chat:1','Persona:1','Character:1','Aux:1','Book:1']);
        delete f.character.extensions;
        f.character.character_book={entries:[{id:7,keys:['alpha'],content:'Embedded',enabled:true,position:'before_char',insertion_order:10}]};
        expect((await f.build()).warnings.worldInfoActivated).toContain('__embedded__:Aria:7');
    });
    test('depth, examples, outlet and author-note positions reach the assembled prompt', async () => {
        const f=fixture();
        f.chat[0].chat_metadata={note_prompt:'Note',note_interval:1,note_depth:0,note_position:1,note_role:0};
        f.session.settings.oai_settings.prompts[0].content='Main {{outlet::my-outlet}}';
        f.save([f.entry(1,'Depth',{position:4,depth:0,role:1}),f.entry(2,'<START>\nReader: Example\nAria: Reply',{position:5}),f.entry(3,'Outlet',{position:7,outletName:'my-outlet'}),f.entry(4,'Before-note',{position:2}),f.entry(5,'After-note',{position:3})]);
        const built=await f.build();
        expect(built.messages[0].content).toBe('Main Outlet');
        expect(built.messages).toContainEqual({role:'user',content:'Depth'});
        expect(built.messages).toContainEqual({role:'system',content:'Before-note\nNote\nAfter-note'});
        expect(built.messages).toContainEqual({role:'system',name:'example_user',content:'Example'});
    });
    test.each([true, false])('source quiet skipWIAN=%s controls only source depth and outlet additions', async skipWIAN => {
        const f = fixture();
        f.chat[0].chat_metadata = { note_prompt: 'Saved note', note_interval: 1, note_depth: 0, note_position: 1, note_role: 0 };
        f.session.settings.oai_settings.prompts[0].content = 'Main {{outlet::quiet-outlet}}';
        f.save([
            f.entry(1, 'Depth lore', { position: 4, depth: 0, role: 1 }),
            f.entry(2, 'Outlet lore', { position: 7, outletName: 'quiet-outlet' }),
            f.entry(3, 'Before lore'), f.entry(4, 'After lore', { position: 1 }),
            f.entry(5, '<START>\nReader: Quiet example\nAria: Quiet answer', { position: 5 }),
            f.entry(6, 'Before note', { position: 2 }),
        ]);
        const built = await f.build({ type: 'quiet', input: 'alpha', sourceQuiet: { skipWIAN } });
        expect(built.messages[0].content.trim()).toBe(skipWIAN ? 'Main' : 'Main Outlet lore');
        expect(contents(built).includes('Depth lore')).toBe(!skipWIAN);
        for (const text of ['Before lore', 'After lore', 'Quiet example', 'Before note', 'Saved note']) expect(contents(built)).toContain(text);
        expect(built.warnings.worldInfoActivated).toHaveLength(6);
        expect(f.chat[0].chat_metadata).toEqual({ note_prompt: 'Saved note', note_interval: 1, note_depth: 0, note_position: 1, note_role: 0 });
    });
    test('timed metadata is proposed in isolation and actual cooldown suppresses later reactivation', async () => {
        const f=fixture(); f.save([f.entry(1,'Timed',{cooldown:3})]);
        const first=await f.build();
        expect(first.macroEffects.localDirty).toBe(true);
        expect(f.chat[0].chat_metadata.timedWorldInfo).toBeUndefined();
        f.chat[0].chat_metadata=first.macroEffects.metadata;
        f.chat.push({is_user:true,mes:'alpha',name:'Reader'});
        const second=await f.build();
        expect(second.warnings.worldInfoActivated).toEqual([]);
        const preview=await f.build({preview:true});
        expect(preview.warnings.worldInfoActivated).toEqual(['Book:1']); // Upstream dry-run excludes saved sticky/cooldown effects.
    });
    test('legacy global display regex is migrated for World Info without changing settings', async () => {
        const f = fixture();
        f.save([f.entry(1, 'Old lore')]);
        const legacy = { findRegex: '/Old/g', replaceString: 'Migrated', placement: [0], trimStrings: [] };
        f.session.extensionSettings.regex = [legacy];
        expect(contents(await f.build())).toContain('Migrated lore');
        expect(f.session.extensionSettings.regex).toEqual([legacy]);
    });
    test('World Info regex uses prompt-only and depth gating, capture trimming and explicit scoped consent', async () => {
        const f=fixture();
        f.save([f.entry(1,'[alpha]',{position:4,depth:2})]);
        f.session.extensionSettings.regex=[{findRegex:'/\\[(.*?)\\]/g',replaceString:'GLOBAL $1',trimStrings:[],placement:[5],promptOnly:true,minDepth:1,maxDepth:3}];
        f.character.extensions={regex_scripts:[{findRegex:'/GLOBAL/g',replaceString:'SCOPED',trimStrings:[],placement:[5],promptOnly:true}]};
        expect(contents(await f.build())).toContain('GLOBAL alpha');
        f.session.extensionSettings.character_allowed_regex=['Aria.png'];
        expect(contents(await f.build())).toContain('SCOPED alpha');
    });
    test('missing, corrupt, oversized or unsafe selected books are errors without mutation', async () => {
        const f=fixture();
        await expect(f.build()).rejects.toThrow('missing or unreadable');
        f.save([f.entry(1,'Saved')]); const file=path.join(f.worlds,'Book.json');
        fs.writeFileSync(file,'{bad'); await expect(f.build()).rejects.toThrow('invalid JSON');
        fs.writeFileSync(file,'x'.repeat(4_194_305)); await expect(f.build()).rejects.toThrow('limit');
        f.session.settings.world_info_settings.world_info.globalSelect=['../escape'];
        await expect(f.build()).rejects.toThrow('valid identifier');
    });
    test('preview and actual pure prompt preparation do not rewrite an owned transcript', async () => {
        const f=fixture(); f.save([f.entry(1,'{{incvar::loreCounter}}')]);
        const file=path.join(f.root,'Chat.jsonl'); writeChat(file,f.chat); const before=fs.readFileSync(file,'utf8');
        expect((await f.build({preview:true})).macroEffects.metadata.variables.loreCounter).toBe(1);
        expect((await f.build()).macroEffects.metadata.variables.loreCounter).toBe(1);
        expect(fs.readFileSync(file,'utf8')).toBe(before);
        expect(readChat(file)[0].chat_metadata.variables).toBeUndefined();
    });
    test('concurrent chat requests do not share scanner settings, variable effects or context', async () => {
        const a=fixture(),b=fixture(); a.save([a.entry(1,'A {{incvar::count}}')]); b.save([b.entry(2,'B {{incvar::count}}')]);
        const [one,two]=await Promise.all([a.build(),b.build()]);
        expect(one.warnings.worldInfoActivated).toEqual(['Book:1']); expect(two.warnings.worldInfoActivated).toEqual(['Book:2']);
        expect(one.macroEffects.metadata.variables.count).toBe(1); expect(two.macroEffects.metadata.variables.count).toBe(1);
    });
    test.each([2,3])('Persona author-note placement %s and large WI depths use actual note rules', async position => {
        const f=fixture();
        f.session.settings.power_user={persona_description:'Persona',persona_description_position:position};
        f.chat[0].chat_metadata={note_prompt:'Note',note_interval:1,note_depth:0,note_position:1};
        f.save([f.entry(1,'Before-note',{position:2}),f.entry(2,'After-note',{position:3}),f.entry(3,'Deep',{position:4,depth:200})]);
        const built=await f.build();
        const note = position===2 ? 'Persona\nBefore-note\nNote\nAfter-note' : 'Before-note\nNote\nAfter-note\nPersona';
        expect(built.messages).toContainEqual({role:'system',content:note});
        expect(contents(built)).toContain('Deep');
        f.chat[0].chat_metadata.note_interval=2;
        expect(contents(await f.build())).not.toContain('Note');
    });
    test('relative author notes stay adjacent to main and preset regex needs explicit consent', async () => {
        const f=fixture(); f.save([f.entry(1,'Source')]);
        f.chat[0].chat_metadata={note_prompt:'Before-main',note_interval:1,note_position:2};
        f.session.settings.oai_settings.preset_settings_openai='Owned';
        f.session.settings.oai_settings.extensions={regex_scripts:[{findRegex:'/Source/',replaceString:'Preset',placement:[5],promptOnly:true,trimStrings:[]}]};
        expect((await f.build()).messages.slice(0,2)).toEqual([{role:'system',content:'Before-main'},{role:'system',content:'Main'}]);
        expect(contents(await f.build())).toContain('Source');
        f.session.extensionSettings.preset_allowed_regex={openai:['Owned']};
        expect(contents(await f.build())).toContain('Preset');
    });
    test('pathological WI regex cannot block the host event loop and the next request recovers', async () => {
        const f=fixture(); f.save([f.entry(1,'Never',{key:['/(a+)+$/']})]);
        f.chat[1].mes='a'.repeat(20000)+'!';
        const start=Date.now();
        const pending=f.build();
        // Attach rejection immediately while independently checking host responsiveness.
        const stopped=expect(pending).rejects.toThrow('time limit');
        await new Promise(resolve=>setTimeout(resolve,50));
        expect(Date.now()-start).toBeLessThan(1000);
        await stopped;
        f.save([f.entry(2,'Recovered',{constant:true})]);
        expect(contents(await f.build())).toContain('Recovered');
    },15000);
});
