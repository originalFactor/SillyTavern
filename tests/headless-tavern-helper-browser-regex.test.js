import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings, readCharacterSync } from '../dist/src/headless/session.js';
import { getRegexSettings, prepareRawRegexAppend, prepareRegexScopeRevocation } from '../dist/src/headless/regex-management.js';
import { createBrowserRegexService } from '../dist/src/headless/tavern-helper-browser-regex.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { createNativeResourceApi, readTavernHelperRegexSnapshot, prepareTavernHelperRegexReplacement } from '../dist/src/headless/tavern-helper-resource-api.js';
import {
    admitBrowserExecution, admitBrowserExecutionOperation, readBrowserExecutionGrant,
    saveBrowserExecutionGrant, stopBrowserExecution,
} from '../dist/src/headless/tavern-helper-browser-owner.js';

let root, session, selection, identity, owner, controller, service, previousDataRoot;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const settingsFile = () => path.join(root, 'settings.json');
const bytes = () => fs.readFileSync(settingsFile());
const stored = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
const journal = () => path.join(root, 'api-v1-tavern-helper-browser', sha(JSON.stringify([path.resolve(root), session.handle])), 'operations', `${owner.ownerId}.json`);
const script = (extra = {}) => ({ id: crypto.randomUUID(), scriptName: 'Imported name', findRegex: '/before/g', replaceString: 'after', placement: [1, 2], ...extra });
function newService(overrides = {}) {
    return createBrowserRegexService({ session, identity, selection: { ...selection }, selectionNow: () => selection,
        signal: controller.signal, assertActive() {}, async beforeCommit() {}, ...overrides });
}
function approve(capabilities = ['dom', 'data']) {
    const plan = { bundleDigest: sha('raw-regex-browser'), bridgeVersion: 'browser-regex-test', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities, plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}
const stopOwner = () => stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
const argsFor = scripts => ({ expectedRevision: getRegexSettings(session).revision, scripts });
const dispatch = (args, requestId = 'raw-import') => service.dispatch('regex.import-raw', args, requestId);
function deferred() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}
beforeEach(() => {
    previousDataRoot = globalThis.DATA_ROOT; delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-raw-regex-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'Reader', main_api: 'openai',
        oai_settings: { preset_settings_openai: 'PrivatePreset', custom_include_headers: 'Authorization: private-provider' },
        private_vendor: { api_key: 'private-original', nested: ['keep', { opaque: true }] },
        extension_settings: {
            regex: [script({ scriptName: 'Existing', vendor: { secret: 'private-regex' } })],
            disabledExtensions: ['regex', 'other-extension'],
            character_allowed_regex: ['Ada.png'], preset_allowed_regex: { openai: ['ApprovedPreset'] },
            private_extension: { password: 'private-extension' },
        },
    });
    session = { handle: 'raw-regex-test', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    selection = { presetName: 'PrivatePreset', characterId: 'Ada', chatId: 'ApprovedChat' };
    controller = new AbortController(); approve(); service = newService();
});
afterEach(() => {
    controller.abort(); jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe('owner-bound native raw regex imports', () => {
    test('appends an ordered batch verbatim without enabling regex, authorizing scopes or touching private settings/grants', async () => {
        const before = readSettings(session.directories), grant = readBrowserExecutionGrant(session);
        const scripts = [script({ scriptName: '', placement: [0], vendor: { nested: [true, null, { literal: '{{setglobalvar::never::yes}}' }], ...JSON.parse('{"__proto__":{"opaque":"preserved"}}') } }),
            script({ scriptName: 'Second', disabled: true, trimStrings: [' leading '], unknownLegacy: { placement: 4 } })];
        const receipt = await dispatch(argsFor(scripts));
        const saved = stored();
        expect(receipt).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: true, revision: getRegexSettings(session).revision, ids: scripts.map(value => value.id) } });
        expect(saved.extension_settings.regex).toEqual([...before.extension_settings.regex, ...scripts]);
        const { regex: _regex, ...otherExtensions } = saved.extension_settings;
        const { regex: _beforeRegex, ...beforeExtensions } = before.extension_settings;
        expect(otherExtensions).toEqual(beforeExtensions);
        expect(saved.private_vendor).toEqual(before.private_vendor);
        expect(saved.oai_settings.custom_include_headers).toBe(before.oai_settings.custom_include_headers);
        expect(readBrowserExecutionGrant(session)).toEqual(grant);
        expect(getRegexSettings(session).settings.enabled).toBe(false);
        expect(await dispatch(argsFor([script()]), 'cannot-continue-old-realm')).toMatchObject({ error: { code: 'conflict' } });
    });

    test('preparation has no effects, detaches caller data and publication merges the latest unrelated settings', () => {
        const scripts = [script({ vendor: { nested: ['original'] } })], before = bytes();
        const prepared = prepareRawRegexAppend(session, getRegexSettings(session).revision, scripts);
        expect(bytes()).toEqual(before);
        scripts[0].scriptName = 'Caller mutation'; scripts[0].vendor.nested[0] = 'Caller mutation'; scripts.push(script());
        const latest = stored(); latest.private_vendor.nested.push('independent'); latest.extension_settings.new_private = { password: 'latest-secret' };
        writeSettings(session.directories, latest);
        prepared.assertCurrent(); prepared.publish();
        const saved = stored();
        expect(saved.extension_settings.regex.at(-1)).toMatchObject({ scriptName: 'Imported name', vendor: { nested: ['original'] } });
        expect(saved.extension_settings.regex.map(value => value.id)).toEqual([latest.extension_settings.regex[0].id, scripts[0].id]);
        expect(saved.private_vendor).toEqual(latest.private_vendor);
        expect(saved.extension_settings.new_private).toEqual(latest.extension_settings.new_private);
        expect(getRegexSettings(session).revision).toBe(prepared.revision);
        expect(() => prepared.publish()).toThrow('already');
    });

    test('stale revisions never append and keep a permanent typed failure receipt', async () => {
        const args = argsFor([script()]), latest = stored(); latest.extension_settings.regex[0].replaceString = 'Independent edit';
        writeSettings(session.directories, latest); const before = bytes();
        expect(await dispatch(args)).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        service = newService();
        expect(await dispatch(args)).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'conflict' } });
        expect(bytes()).toEqual(before);
    });

    test.each(['characterId', 'chatId', 'presetName', 'groupId', 'abort', 'settings'])('rejects %s drift while the final commit gate is awaited without publishing', async field => {
        const entered = deferred(), resume = deferred(), args = argsFor([script()]);
        service = newService({ async beforeCommit() { entered.release(); await resume.promise; } });
        const pending = dispatch(args); await entered.promise;
        if (field === 'abort') controller.abort();
        else if (field === 'settings') {
            const latest = stored(); latest.extension_settings.character_allowed_regex.push('Other.png'); writeSettings(session.directories, latest);
        } else selection = { ...selection, [field]: 'Changed' };
        const before = bytes(); resume.release();
        expect(await pending).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(bytes()).toEqual(before);
    });

    test('a stopped durable owner during the commit gate cannot publish or acknowledge success', async () => {
        const entered = deferred(), resume = deferred(), args = argsFor([script()]);
        service = newService({ async beforeCommit() { entered.release(); await resume.promise; } });
        const pending = dispatch(args); await entered.promise; stopOwner(); const before = bytes(); resume.release();
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(bytes()).toEqual(before);
        service = newService(); expect(await dispatch(args)).toMatchObject({ dispatchAuthorized: false, status: 'unknown' });
        expect(bytes()).toEqual(before);
    });

    test('a group-approved owner pins the group rather than only character/chat selection', async () => {
        stopOwner(); selection = { groupId: 'Group', chatId: 'Shared', presetName: 'PrivatePreset' }; approve();
        const entered = deferred(), resume = deferred(), args = argsFor([script()]);
        service = newService({ async beforeCommit() { entered.release(); await resume.promise; } });
        const pending = dispatch(args); await entered.promise;
        selection = { ...selection, groupId: 'OtherGroup' }; const before = bytes(); resume.release();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } }); expect(bytes()).toEqual(before);
    });

    test.each([
        ['unknown field', value => ({ ...value, enabled: true })],
        ['missing revision', ({ scripts }) => ({ scripts })],
        ['nonstring revision', value => ({ ...value, expectedRevision: null })],
        ['empty batch', value => ({ ...value, scripts: [] })],
        ['nonobject script', value => ({ ...value, scripts: ['not a script'] })],
    ])('rejects exact-wire violation %s before the publication gate', async (_label, change) => {
        const before = bytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await dispatch(change(argsFor([script()])))).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
    });

    test.each([
        ['missing native fields', () => ({ id: crypto.randomUUID(), scriptName: 'Invalid', findRegex: 'x' })],
        ['non-UUID ID', () => script({ id: 'plain-id' })],
        ['nonstring name', () => script({ scriptName: 42 })],
        ['invalid placement', () => script({ placement: [4] })],
        ['invalid flag', () => script({ disabled: 'yes' })],
        ['depth overflow', () => script({ maxDepth: 10001 })],
        ['credential leaf', () => script({ vendor: { nested: [{ api_key: 'must-not-import' }] } })],
        ['credential URL', () => script({ vendor: { endpoint: 'https://reader:password@example.com/' } })],
        ['byte overflow', () => script({ vendor: 'x'.repeat(1_048_576) })],
    ])('rejects %s without effects', async (_label, make) => {
        const before = bytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await dispatch(argsFor([make()]))).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
    });

    test.each(['batch', 'existing'])('rejects duplicate IDs in %s without effects', async where => {
        const first = script(), scripts = where === 'batch' ? [first, { ...first, scriptName: 'Duplicate' }] : [script({ id: stored().extension_settings.regex[0].id })];
        const before = bytes();
        expect(await dispatch(argsFor(scripts))).toMatchObject({ error: { code: where === 'batch' ? 'validation' : 'conflict' } });
        expect(bytes()).toEqual(before);
    });

    test('bounds the combined script count and combined JSON document rather than just each batch', async () => {
        const latest = stored(); latest.extension_settings.regex = Array.from({ length: 512 }, () => script()); writeSettings(session.directories, latest);
        const before = bytes(); expect(await dispatch(argsFor([script()]))).toMatchObject({ error: { code: 'validation' } }); expect(bytes()).toEqual(before);
        latest.extension_settings.regex = [script({ vendor: 'x'.repeat(600_000) })]; writeSettings(session.directories, latest); service = newService();
        const secondBefore = bytes(); expect(await dispatch(argsFor([script({ vendor: 'y'.repeat(600_000) })]), 'combined-bytes')).toMatchObject({ error: { code: 'validation' } }); expect(bytes()).toEqual(secondBefore);
    });

    test.each(['corrupt JSON', 'corrupt container', 'invalid stored script', 'oversized stored document'])('does not overwrite %s', async mode => {
        const args = argsFor([script()]);
        if (mode === 'corrupt JSON') fs.writeFileSync(settingsFile(), '{broken');
        else {
            const latest = stored();
            if (mode === 'corrupt container') latest.extension_settings.regex = {};
            if (mode === 'invalid stored script') latest.extension_settings.regex[0].placement = 'invalid';
            if (mode === 'oversized stored document') latest.extension_settings.regex[0].vendor = 'x'.repeat(1_048_576);
            writeSettings(session.directories, latest);
            if (mode === 'invalid stored script') args.expectedRevision = getRegexSettings(session).revision;
        }
        const before = bytes(); expect(await dispatch(args)).toMatchObject({ error: { code: mode === 'invalid stored script' ? 'validation' : 'storage' } }); expect(bytes()).toEqual(before);
    });

    test('the native primitive rejects non-JSON and excessive structural inputs without invoking source hooks', () => {
        const before = bytes(), revision = getRegexSettings(session).revision, hook = jest.fn(() => 'unexpected');
        for (const opaque of [undefined, NaN, 1n, hook, new Date(), new Array(2)]) {
            expect(() => prepareRawRegexAppend(session, revision, [script({ opaque })])).toThrow();
        }
        const accessor = {}; Object.defineProperty(accessor, 'value', { enumerable: true, get: hook });
        expect(() => prepareRawRegexAppend(session, revision, [script({ opaque: accessor })])).toThrow();
        const cyclic = {}; cyclic.self = cyclic;
        expect(() => prepareRawRegexAppend(session, revision, [script({ opaque: cyclic })])).toThrow();
        const deep = {}; let cursor = deep; for (let index = 0; index < 100; index++) cursor = cursor.child = {};
        expect(() => prepareRawRegexAppend(session, revision, [script({ opaque: deep })])).toThrow();
        expect(hook).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
    });

    test('duplicate completed and pending receipts are observation-only after service recreation', async () => {
        const args = argsFor([script()]); await dispatch(args); const before = bytes();
        expect(await dispatch(args)).toMatchObject({ dispatchAuthorized: false, result: { fresh: false, requiresReview: true, ids: args.scripts.map(value => value.id) } });
        service = newService();
        expect(await dispatch(args)).toMatchObject({ dispatchAuthorized: false, result: { fresh: false, requiresReview: true } }); expect(bytes()).toEqual(before);
        const pendingArgs = argsFor([script()]); admitBrowserExecutionOperation(session, identity, { requestId: 'lost-admission', operation: 'regex.import-raw', args: pendingArgs });
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await dispatch(pendingArgs, 'lost-admission')).toEqual({ dispatchAuthorized: false, status: 'pending' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
        service = newService(); await expect(dispatch({ ...pendingArgs, scripts: [script()] }, 'lost-admission')).rejects.toMatchObject({ code: 'conflict' }); expect(bytes()).toEqual(before);
    });

    test.each([false, true])('attempted publication failure afterRename=%s is permanently unknown and cannot replay', async afterRename => {
        const args = argsFor([script()]), before = bytes(), rename = fs.renameSync; let publications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (String(destination) !== settingsFile()) return rename(source, destination);
            publications++;
            if (afterRename) rename(source, destination);
            throw Object.assign(new Error('Unconfirmed settings publication'), { code: 'EIO' });
        });
        expect(await dispatch(args)).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        fault.mockRestore(); const after = bytes();
        if (afterRename) expect(stored().extension_settings.regex.at(-1)).toEqual(args.scripts[0]); else expect(after).toEqual(before);
        service = newService(); expect(await dispatch(args)).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(publications).toBe(1); expect(bytes()).toEqual(after);
    });

    test('lost terminal receipt acknowledgement fences the owner and never repeats the settings append', async () => {
        const args = argsFor([script()]), rename = fs.renameSync; let publications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (String(destination) === settingsFile()) publications++;
            if (String(destination) === journal() && publications) throw Object.assign(new Error('Lost terminal acknowledgement'), { code: 'EIO' });
            return result;
        });
        await expect(dispatch(args)).rejects.toMatchObject({ code: 'unknown', retryable: false });
        fault.mockRestore(); const before = bytes(); service = newService();
        expect(await dispatch(args)).toMatchObject({ dispatchAuthorized: false, status: 'unknown' });
        expect(stored().extension_settings.regex.at(-1)).toEqual(args.scripts[0]); expect(publications).toBe(1); expect(bytes()).toEqual(before);
    });

    test('missing data capability cannot publish regex or acquire additional approval', async () => {
        stopOwner(); approve(['dom']); service = newService(); const before = bytes(), grant = readBrowserExecutionGrant(session);
        expect(await dispatch(argsFor([script()]))).toMatchObject({ error: { code: 'confirmation_required' } });
        expect(readBrowserExecutionGrant(session)).toEqual(grant); expect(bytes()).toEqual(before);
    });
});

const nativeHost = () => ({ session: () => session, selection: () => selection, assertActive() {} });
const nativeApi = () => createNativeResourceApi({ ...nativeHost(), async emit() {}, diagnostic() {}, applyMacroLike: value => value });
const presetFile = name => path.join(session.directories.openAI_Settings, `${name}.json`);
const namedPreset = () => JSON.parse(fs.readFileSync(presetFile('PrivatePreset'), 'utf8'));
const cardFile = id => path.join(session.directories.characters, `${id}.png`);
const scopedBytes = () => [bytes(), fs.readFileSync(cardFile('Ada')), fs.readFileSync(cardFile('Zed')), fs.readFileSync(presetFile('PrivatePreset'))].map(sha);
const optionArgs = option => option === undefined ? {} : { option };
async function inspect(option) {
    const receipt = await service.dispatch('regex.inspect', optionArgs(option), 'inspect');
    expect(receipt).toMatchObject({ dispatchAuthorized: false, status: 'done' });
    return receipt.result;
}
const replace = (option, snapshot, regexes = snapshot.regexes, requestId = 'replace') => service.dispatch('regex.replace', { ...optionArgs(option), expectedRevision: snapshot.revision, regexes }, requestId);
const completeRule = (name, extra = {}) => script({ scriptName: name, trimStrings: [], disabled: false, runOnEdit: true, markdownOnly: true, promptOnly: false, minDepth: null, maxDepth: null, ...extra });

describe('owner-bound source Tavern Regex scopes', () => {
    beforeEach(async () => {
        const settings = stored();
        settings.extension_settings.regex = [completeRule('Global enabled', { vendor: { secret: 'private-regex' } }), completeRule('Global disabled', { disabled: true })];
        settings.oai_settings.extensions = { regex_scripts: [completeRule('Live active')], private_vendor: { api_key: 'private-active' }, tavern_helper: { scripts: [], opaque: ['active'] } };
        writeSettings(session.directories, settings);
        fs.writeFileSync(presetFile('PrivatePreset'), JSON.stringify({ temperature: 0.37, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], api_key: 'private-preset', custom_include_headers: 'Authorization: private-named',
            extensions: { regex_scripts: [completeRule('Saved named')], private_vendor: { password: 'private-extension-preset' }, tavern_helper: { scripts: [], opaque: ['named'] } } }));
        await saveCharacter(session, { characterId: 'Ada', card: { spec: 'chara_card_v3', spec_version: '3.0', vendor_top: { keep: ['raw', 1] },
            data: { name: 'Ada', description: 'Unchanged', extensions: { regex_scripts: [completeRule('Character enabled'), completeRule('Character disabled', { disabled: true })], private_vendor: { api_key: 'private-card' }, opaque: { nested: true } } } } });
        await saveCharacter(session, { characterId: 'Zed', card: { name: 'Last card', description: 'V1 raw card', vendor_top: { keep: 'v1' }, extensions: { regex_scripts: [completeRule('V1 character')], private_vendor: { password: 'private-v1' } } } });
    });

    test.each([
        undefined, { scope: 'all' }, { scope: 'global' }, { scope: 'character', enable_state: 'disabled' },
        { type: 'global' }, { type: 'character', name: 'aDA.PNG' }, { type: 'preset', name: 'in_use' }, { type: 'preset', name: 'PrivatePreset' },
        { type: 'global', scope: 'ignored-invalid', enable_state: { ignored: true } },
    ])('inspects source-compatible public results for %j without publication or retirement', async option => {
        const before = scopedBytes(), grant = readBrowserExecutionGrant(session);
        const snapshot = await inspect(option);
        expect(snapshot).toEqual({ revision: expect.stringMatching(/^[a-f0-9]{64}$/), regexes: nativeApi().getTavernRegexes(option) });
        expect(JSON.stringify(snapshot)).not.toMatch(/private-|vendor|api_key|password/);
        expect(await inspect(option)).toEqual(snapshot);
        snapshot.regexes[0].script_name = 'Detached edit';
        expect((await inspect(option)).regexes[0].script_name).not.toBe('Detached edit');
        expect(scopedBytes()).toEqual(before); expect(readBrowserExecutionGrant(session)).toEqual(grant);
    });

    test.each([
        { type: 'global' }, { type: 'character', name: 'Ada' }, { type: 'character', name: 'Zed.png' },
        { type: 'preset', name: 'in_use' }, { type: 'preset', name: 'PrivatePreset' },
    ])('publishes %j with native conversion and retains unrelated/private data and grants', async option => {
        const before = stored(), cardBefore = readCharacterSync(session, option.name === 'Zed.png' ? 'Zed' : 'Ada').raw, presetBefore = namedPreset(), grant = readBrowserExecutionGrant(session);
        const snapshot = await inspect(option), regex = { ...snapshot.regexes[0], script_name: '', replace_string: 'source replacement', source: { user_input: false, ai_output: true, slash_command: true, world_info: true, reasoning: true }, destination: { display: false, prompt: true }, min_depth: -1, max_depth: 10 };
        const args = { ...optionArgs(option), expectedRevision: snapshot.revision, regexes: [regex] };
        expect(await service.dispatch('regex.replace', args, 'replace')).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: true } });
        const saved = stored(), source = nativeApi().getTavernRegexes(option);
        expect(source).toEqual([{ ...regex, script_name: `未命名-${regex.id}` }]);
        expect(regex.script_name).toBe('');
        const raw = option.type === 'global' ? saved.extension_settings.regex[0] : option.type === 'character'
            ? (readCharacterSync(session, option.name === 'Zed.png' ? 'Zed' : 'Ada').raw.data?.extensions ?? readCharacterSync(session, 'Zed').raw.extensions).regex_scripts[0]
            : (option.name === 'in_use' ? saved.oai_settings : namedPreset()).extensions.regex_scripts[0];
        expect(raw).toMatchObject({ scriptName: `未命名-${regex.id}`, replaceString: 'source replacement', placement: [2, 3, 5, 6], substituteRegex: 0, markdownOnly: false, promptOnly: true, minDepth: -1, maxDepth: 10 });
        expect(raw).not.toHaveProperty('script_name'); expect(raw).not.toHaveProperty('vendor');
        expect(saved.private_vendor).toEqual(before.private_vendor);
        expect(saved.extension_settings.disabledExtensions).toEqual(before.extension_settings.disabledExtensions);
        expect(saved.extension_settings.character_allowed_regex).toEqual(before.extension_settings.character_allowed_regex);
        expect(saved.extension_settings.preset_allowed_regex).toEqual(before.extension_settings.preset_allowed_regex);
        expect(saved.oai_settings.custom_include_headers).toBe(before.oai_settings.custom_include_headers);
        if (option.type === 'character') {
            const current = readCharacterSync(session, option.name === 'Zed.png' ? 'Zed' : 'Ada').raw;
            expect(current.vendor_top).toEqual(cardBefore.vendor_top);
            expect(current.data?.extensions.private_vendor ?? current.extensions.private_vendor).toEqual(cardBefore.data?.extensions.private_vendor ?? cardBefore.extensions.private_vendor);
            if (option.name === 'Zed.png') expect(current).not.toHaveProperty('data');
        }
        if (option.type === 'preset') {
            expect(namedPreset().api_key).toBe(presetBefore.api_key);
            expect(namedPreset().custom_include_headers).toBe(presetBefore.custom_include_headers);
            expect(namedPreset().extensions.private_vendor).toEqual(presetBefore.extensions.private_vendor);
            expect(saved.oai_settings.extensions.private_vendor).toEqual(before.oai_settings.extensions.private_vendor);
        }
        expect(readBrowserExecutionGrant(session)).toEqual(grant);
        await expect(inspect(option)).rejects.toMatchObject({ code: 'conflict' });
        service = newService(); const after = scopedBytes();
        expect(await service.dispatch('regex.replace', args, 'replace')).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: false, requiresReview: true } });
        expect(scopedBytes()).toEqual(after);
    });

    test.each(['all', 'global', 'character'])('legacy %s partitions per-entry scope, without applying read filters to replacement', async scope => {
        const option = { scope }, snapshot = await inspect(option), before = stored(), cardBefore = readCharacterSync(session, 'Ada').raw;
        expect(snapshot.regexes.every(regex => regex.scope === 'global' || regex.scope === 'character')).toBe(true);
        const replacement = snapshot.regexes.map(regex => ({ ...regex, script_name: `${regex.script_name} updated` }));
        expect(await replace(option, snapshot, replacement)).toMatchObject({ result: { fresh: true, requiresReview: true } });
        expect(nativeApi().getTavernRegexes(option)).toEqual(replacement);
        if (scope === 'global') expect(readCharacterSync(session, 'Ada').raw).toEqual(cardBefore);
        if (scope === 'character') expect(stored()).toEqual(before);
        expect(nativeApi().getTavernRegexes({ scope })).toEqual(expect.arrayContaining([expect.objectContaining({ enabled: false })]));
    });

    test('missing character reads use the last native card, but modern writes fail without touching that fallback', async () => {
        const option = { type: 'character', name: 'Missing character' }, snapshot = await inspect(option), before = scopedBytes();
        expect(snapshot.regexes.map(regex => regex.script_name)).toEqual(['V1 character']);
        expect(await replace(option, snapshot)).toMatchObject({ error: { code: 'not_found' } });
        expect(scopedBytes()).toEqual(before);
    });

    test('missing named preset replacement is a successful durable no-op that still retires its realm', async () => {
        const option = { type: 'preset', name: 'Missing preset' }, snapshot = await inspect(option), before = scopedBytes();
        expect(snapshot.regexes).toEqual([]);
        expect(await replace(option, snapshot)).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: true } });
        expect(scopedBytes()).toEqual(before); await expect(inspect(option)).rejects.toMatchObject({ code: 'conflict' });
        service = newService(); expect(await replace(option, snapshot)).toMatchObject({ result: { fresh: false, requiresReview: true } });
    });

    test.each([{ scope: 'all' }, { type: 'preset', name: 'in_use' }, { type: 'preset', name: 'PrivatePreset' }])('detaches and validates %j preparation before writes, then merges unrelated settings', async option => {
        const host = nativeHost(), snapshot = await readTavernHelperRegexSnapshot(host, option), before = scopedBytes();
        const input = snapshot.regexes.map(regex => ({ ...regex, replace_string: 'prepared' })), boundOption = { ...option };
        const prepared = await prepareTavernHelperRegexReplacement(host, boundOption, snapshot.revision, input);
        expect(scopedBytes()).toEqual(before);
        input[0].replace_string = 'Caller mutation'; boundOption.type = 'character';
        const settings = stored(); settings.private_vendor.nested.push('independent'); settings.extension_settings.independent = { password: 'new-private' }; writeSettings(session.directories, settings);
        prepared.assertCurrent(); await prepared.publish();
        expect(nativeApi().getTavernRegexes(option).map(regex => regex.replace_string)).toEqual(snapshot.regexes.map(() => 'prepared'));
        expect(stored().private_vendor).toEqual(settings.private_vendor); expect(stored().extension_settings.independent).toEqual(settings.extension_settings.independent);
        expect(() => prepared.assertCurrent()).toThrow('already'); await expect(prepared.publish()).rejects.toMatchObject({ code: 'conflict' });
    });

    test.each(['provider', 'private-extension'])('active preparation fences %s-only drift without publication', async field => {
        const option = { type: 'preset', name: 'in_use' }, host = nativeHost(), snapshot = await readTavernHelperRegexSnapshot(host, option);
        const prepared = await prepareTavernHelperRegexReplacement(host, option, snapshot.revision, snapshot.regexes);
        const settings = stored();
        if (field === 'provider') settings.oai_settings.custom_include_headers = 'Authorization: independent-private';
        else settings.oai_settings.extensions.private_vendor.api_key = 'independent-private';
        writeSettings(session.directories, settings); const before = scopedBytes();
        expect(() => prepared.assertCurrent()).toThrow('changed'); await expect(prepared.publish()).rejects.toMatchObject({ code: 'conflict' });
        expect(scopedBytes()).toEqual(before);
    });

    test('an async updater CAS cannot overwrite an intervening native card edit', async () => {
        const option = { scope: 'all' }, snapshot = await inspect(option), entered = deferred(), resume = deferred();
        const updater = jest.fn(async regexes => { entered.release(); await resume.promise; return regexes.map(regex => ({ ...regex, replace_string: 'Updater replacement' })); });
        const pending = updater(snapshot.regexes); await entered.promise;
        const current = readCharacterSync(session, 'Ada'); current.raw.vendor_top.keep.push('independent');
        await saveCharacter(session, { characterId: 'Ada', card: current.raw, create: false, expectedRevision: current.revision });
        const before = scopedBytes(); resume.release();
        expect(await replace(option, snapshot, await pending)).toMatchObject({ error: { code: 'conflict' } });
        expect(updater).toHaveBeenCalledTimes(1); expect(scopedBytes()).toEqual(before);
    });

    test.each(['characterId', 'groupId', 'chatId', 'presetName', 'global', 'card', 'catalog', 'named', 'active-private', 'whole-plan'])('rejects %s drift at the whole-plan commit gate without a partial write', async field => {
        const option = field === 'named' ? { type: 'preset', name: 'PrivatePreset' } : field === 'active-private' ? { type: 'preset', name: 'in_use' } : { scope: 'all' };
        const snapshot = await inspect(option), entered = deferred(), resume = deferred();
        service = newService({ async beforeCommit() { entered.release(); await resume.promise; if (field === 'whole-plan') throw new ApiError(409, 'conflict', 'Approved whole plan changed.'); } });
        const pending = replace(option, snapshot);
        await Promise.race([entered.promise, pending.then(receipt => { throw new Error(`Replacement completed before the commit gate: ${JSON.stringify(receipt)}`); })]);
        if (['characterId', 'groupId', 'chatId', 'presetName'].includes(field)) selection = { ...selection, [field]: 'Changed selection' };
        else if (field === 'global' || field === 'active-private') {
            const settings = stored();
            if (field === 'global') settings.extension_settings.character_allowed_regex.push('Independent.png');
            else settings.oai_settings.extensions.private_vendor.api_key = 'Changed private value';
            writeSettings(session.directories, settings);
        } else if (field === 'card') {
            const current = readCharacterSync(session, 'Ada'); current.raw.vendor_top.keep.push('Independent card');
            await saveCharacter(session, { characterId: 'Ada', card: current.raw, create: false, expectedRevision: current.revision });
        } else if (field === 'catalog') await saveCharacter(session, { characterId: 'New', card: { name: 'Independent catalog' } });
        else if (field === 'named') { const current = namedPreset(); current.api_key = 'Independent private'; fs.writeFileSync(presetFile('PrivatePreset'), JSON.stringify(current)); }
        const before = scopedBytes(); resume.release();
        expect(await pending).toMatchObject({ status: 'done', error: { code: 'conflict' } }); expect(scopedBytes()).toEqual(before);
    });

    test.each([
        ['unknown option', args => ({ ...args, option: { scope: 'all', unknown: true } })],
        ['invalid legacy filter', args => ({ ...args, option: { scope: 'all', enable_state: 'not-valid' } })],
        ['unknown argument', args => ({ ...args, enabled: true })],
        ['nonstring revision', args => ({ ...args, expectedRevision: 42 })],
        ['opaque source field', args => ({ ...args, regexes: args.regexes.map(regex => ({ ...regex, vendor: { secret: 'must-not-write' } })) })],
        ['invalid later partition', args => ({ ...args, regexes: args.regexes.map(regex => regex.scope === 'character' ? { ...regex, source: { ...regex.source, user_input: 'wrong' } } : regex) })],
        ['invalid flag', args => ({ ...args, regexes: [{ ...args.regexes[0], enabled: 'yes' }] })],
        ['invalid depth', args => ({ ...args, regexes: [{ ...args.regexes[0], max_depth: 10001 }] })],
        ['invalid nested field', args => ({ ...args, regexes: [{ ...args.regexes[0], destination: { display: true, private: true } }] })],
        ['per-scope overflow', args => ({ ...args, regexes: Array.from({ length: 513 }, (_, index) => ({ ...args.regexes[0], id: `rule-${index}` })) })],
        ['byte overflow', args => ({ ...args, regexes: [{ ...args.regexes[0], replace_string: 'x'.repeat(2_097_152) }] })],
    ])('rejects %s before the publication gate with all files unchanged', async (_label, change) => {
        const option = { scope: 'all' }, snapshot = await inspect(option), before = scopedBytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        const args = change({ option, expectedRevision: snapshot.revision, regexes: snapshot.regexes });
        expect(await service.dispatch('regex.replace', args, 'malformed')).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(scopedBytes()).toEqual(before);
    });

    test('bounds each legacy partition independently rather than rejecting 1024 legitimate source rules', async () => {
        const settings = stored(); settings.extension_settings.regex = Array.from({ length: 512 }, (_, index) => completeRule(`Global ${index}`)); writeSettings(session.directories, settings);
        const current = readCharacterSync(session, 'Ada'); current.raw.data.extensions.regex_scripts = Array.from({ length: 512 }, (_, index) => completeRule(`Character ${index}`));
        await saveCharacter(session, { characterId: 'Ada', card: current.raw, create: false, expectedRevision: current.revision });
        const option = { scope: 'all' }, snapshot = await inspect(option);
        expect(snapshot.regexes.map(regex => regex.script_name)).toEqual([...settings.extension_settings.regex.map(regex => regex.scriptName), ...current.raw.data.extensions.regex_scripts.map(regex => regex.scriptName)]);
        expect(await replace(option, snapshot)).toMatchObject({ result: { fresh: true, requiresReview: true } });
        expect(nativeApi().getTavernRegexes(option)).toEqual(snapshot.regexes);
    });

    test.each([false, true])('late card publication failure afterRename=%s records unknown, not atomic success or a replay', async afterRename => {
        const option = { scope: 'all' }, snapshot = await inspect(option), replacement = snapshot.regexes.map(regex => ({ ...regex, replace_string: 'Attempted replacement' }));
        const beforeCard = fs.readFileSync(cardFile('Ada')), rename = fs.renameSync; let cardPublications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (String(destination) !== cardFile('Ada')) return rename(source, destination);
            cardPublications++; if (afterRename) rename(source, destination); throw Object.assign(new Error('Unconfirmed card publication'), { code: 'EIO' });
        });
        expect(await replace(option, snapshot, replacement)).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        fault.mockRestore();
        expect(stored().extension_settings.regex.every(regex => regex.replaceString === 'Attempted replacement')).toBe(true);
        if (afterRename) expect(readCharacterSync(session, 'Ada').raw.data.extensions.regex_scripts.every(regex => regex.replaceString === 'Attempted replacement')).toBe(true);
        else expect(fs.readFileSync(cardFile('Ada')).equals(beforeCard)).toBe(true);
        const after = scopedBytes(); service = newService();
        expect(await replace(option, snapshot, replacement)).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(cardPublications).toBe(1); expect(scopedBytes()).toEqual(after);
    });

    test('a valid source payload that exceeds the retained native card bound fails before the global write', async () => {
        const current = readCharacterSync(session, 'Ada');
        current.raw.vendor_padding = 'x'.repeat(1_048_576 - Buffer.byteLength(JSON.stringify(current.raw)) - 128);
        await saveCharacter(session, { characterId: 'Ada', card: current.raw, create: false, expectedRevision: current.revision });
        const option = { scope: 'all' }, snapshot = await inspect(option), before = scopedBytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        const replacement = snapshot.regexes.map(regex => ({ ...regex, replace_string: regex.scope === 'character' ? 'x'.repeat(4096) : 'Must not publish' }));
        expect(await replace(option, snapshot, replacement)).toMatchObject({ error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(scopedBytes()).toEqual(before);
    });

    test('legacy partition sends every non-global entry to character scope, including entries without scope', async () => {
        const option = { scope: 'all' }, snapshot = await inspect(option), modern = await inspect({ type: 'global' });
        expect(await replace(option, snapshot, modern.regexes)).toMatchObject({ result: { fresh: true, requiresReview: true } });
        expect(stored().extension_settings.regex).toEqual([]);
        expect(nativeApi().getTavernRegexes({ type: 'character' })).toEqual(modern.regexes);
    });

    test('legacy unselected-character replacement does not write its read fallback card', async () => {
        stopOwner(); selection = { presetName: 'PrivatePreset' }; approve(); service = newService();
        const option = { scope: 'all' }, snapshot = await inspect(option), beforeCard = fs.readFileSync(cardFile('Zed'));
        expect(snapshot.regexes.filter(regex => regex.scope === 'character').map(regex => regex.script_name)).toEqual(['V1 character']);
        const replacement = snapshot.regexes.map(regex => ({ ...regex, replace_string: 'Global-only native legacy edit' }));
        expect(await replace(option, snapshot, replacement)).toMatchObject({ result: { fresh: true, requiresReview: true } });
        expect(fs.readFileSync(cardFile('Zed')).equals(beforeCard)).toBe(true);
        expect(stored().extension_settings.regex.every(regex => regex.replaceString === 'Global-only native legacy edit')).toBe(true);
    });

    test('pending replacement receipts are observation-only and never enter the commit gate', async () => {
        const option = { type: 'preset', name: 'PrivatePreset' }, snapshot = await inspect(option), args = { option, expectedRevision: snapshot.revision, regexes: snapshot.regexes };
        admitBrowserExecutionOperation(session, identity, { requestId: 'pending-replace', operation: 'regex.replace', args });
        const before = scopedBytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch('regex.replace', args, 'pending-replace')).toEqual({ dispatchAuthorized: false, status: 'pending' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(scopedBytes()).toEqual(before);
    });

    test('inspect and replace require data approval without widening grants or leaking private resource state', async () => {
        const option = { type: 'preset', name: 'in_use' }, snapshot = await inspect(option);
        stopOwner(); approve(['dom']); service = newService(); const before = scopedBytes(), grant = readBrowserExecutionGrant(session);
        await expect(inspect(option)).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(await replace(option, snapshot)).toMatchObject({ error: { code: 'confirmation_required' } });
        expect(scopedBytes()).toEqual(before); expect(readBrowserExecutionGrant(session)).toEqual(grant);
    });
});

describe('source Regex revoke', () => {
    const character = { type: 'character', avatar: 'Ada.png' };
    const preset = { type: 'preset', apiId: 'openai', presetName: 'ApprovedPreset' };
    const args = target => ({ expectedRevision: getRegexSettings(session).revision, target });
    const revoke = (input, id = 'source-revoke') => service.dispatch('regex.source.revoke', input, id);

    test.each([character, preset])('source Regex revoke removes only the first $type membership while preserving opaque state and grants', async target => {
        const settings = stored();
        settings.extension_settings.regex = [{ id: 'legacy', placement: [0, 4], disabled: true, opaque: { api_key: 'private-script', nested: [null, true] } }];
        settings.extension_settings.character_allowed_regex = ['Ada.png', 'Other.png', 'Ada.png'];
        settings.extension_settings.preset_allowed_regex = { openai: ['ApprovedPreset', 'Other', 'ApprovedPreset'], other: ['Untouched'] };
        writeSettings(session.directories, settings);
        const grant = readBrowserExecutionGrant(session), input = args(target), expected = stored();
        if (target.type === 'character') expected.extension_settings.character_allowed_regex.splice(0, 1);
        else expected.extension_settings.preset_allowed_regex.openai.splice(0, 1);
        expect(await revoke(input)).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: true } });
        expect(stored()).toEqual(expected); expect(readBrowserExecutionGrant(session)).toEqual(grant);
        expect(await revoke(args(target), 'retired')).toMatchObject({ dispatchAuthorized: false, error: { code: 'conflict' } });
        expect(await revoke(input)).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: false, requiresReview: true } });
        service = newService();
        expect(await revoke(input)).toMatchObject({ dispatchAuthorized: false, result: { fresh: false, requiresReview: true } });
        expect(stored()).toEqual(expected);
    });

    test.each([
        { type: 'character', avatar: '' }, { type: 'character', avatar: 'Missing.png' },
        { type: 'preset', apiId: '', presetName: 'ApprovedPreset' }, { type: 'preset', apiId: 'openai', presetName: '' },
        { type: 'preset', apiId: 'missing', presetName: 'ApprovedPreset' }, { type: 'preset', apiId: 'openai', presetName: 'Missing' },
        { type: 'preset', apiId: '__proto__', presetName: 'ApprovedPreset' }, { type: 'preset', apiId: 'constructor', presetName: 'ApprovedPreset' },
    ])('source Regex revoke keeps a fresh native no-op live for $type', async target => {
        const before = bytes(), input = args(target);
        expect(await revoke(input)).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: false } });
        expect(await revoke(input, 'second-noop')).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: false } });
        expect(bytes()).toEqual(before);
        expect(await revoke(args(character), 'then-change')).toMatchObject({ dispatchAuthorized: false, result: { fresh: true, requiresReview: true } });
    });

    test('source Regex revoke missing lists neither creates settings nor saves a no-op', async () => {
        const settings = stored(); delete settings.extension_settings.character_allowed_regex; delete settings.extension_settings.preset_allowed_regex;
        writeSettings(session.directories, settings);
        const before = bytes(), rename = jest.spyOn(fs, 'renameSync');
        for (const target of [character, preset]) expect(await revoke(args(target), target.type)).toMatchObject({ dispatchAuthorized: false, result: { fresh: true, requiresReview: false } });
        expect(rename.mock.calls.filter(([, destination]) => String(destination) === settingsFile())).toEqual([]);
        expect(bytes()).toEqual(before);
    });

    test('source Regex revoke safely removes an own __proto__ preset entry without changing prototypes', async () => {
        const settings = stored(); settings.extension_settings.preset_allowed_regex = JSON.parse('{"__proto__":["ApprovedPreset","Other","ApprovedPreset"],"openai":["Keep"]}');
        writeSettings(session.directories, settings);
        const beforePrototype = Object.getOwnPropertyDescriptors(Object.prototype);
        expect(await revoke(args({ type: 'preset', apiId: '__proto__', presetName: 'ApprovedPreset' }))).toMatchObject({ result: { fresh: true, requiresReview: true } });
        expect(stored().extension_settings.preset_allowed_regex).toEqual(JSON.parse('{"__proto__":["Other","ApprovedPreset"],"openai":["Keep"]}'));
        expect(Object.getOwnPropertyDescriptors(Object.prototype)).toEqual(beforePrototype);
    });

    test('source Regex revoke preparation detaches target, merges latest private edits and is single-use', () => {
        const target = { ...preset }, before = bytes(), prepared = prepareRegexScopeRevocation(session, args(target).expectedRevision, target);
        expect(bytes()).toEqual(before); expect(prepared.requiresReview).toBe(true); target.presetName = 'Caller change';
        const latest = stored(); latest.private_vendor.nested.push('concurrent'); latest.extension_settings.private_extension.password = 'new-secret';
        writeSettings(session.directories, latest); prepared.assertCurrent(); prepared.publish();
        latest.extension_settings.preset_allowed_regex.openai = [];
        expect(stored()).toEqual(latest); expect(() => prepared.publish()).toThrow('already');
    });

    test('source Regex revoke rejects stale CAS with a permanent observation-only failure', async () => {
        const input = args(character), settings = stored(); settings.extension_settings.regex[0].placement = [0]; writeSettings(session.directories, settings);
        const before = bytes();
        expect(await revoke(input)).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'conflict' } });
        service = newService(); expect(await revoke(input)).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'conflict' } });
        expect(bytes()).toEqual(before);
    });

    test.each([
        value => ({ ...value, extra: true }), value => ({ ...value, expectedRevision: '' }), value => ({ ...value, expectedRevision: 'x'.repeat(513) }),
        value => ({ ...value, expectedRevision: null }), value => ({ ...value, target: { ...character, extra: true } }),
        value => ({ ...value, target: { type: 'character' } }), value => ({ ...value, target: { type: 'character', avatar: 1 } }),
        value => ({ ...value, target: { type: 'character', avatar: 'x'.repeat(513) } }), value => ({ ...value, target: { type: 'global', avatar: 'Ada.png' } }),
        value => ({ ...value, target: { ...preset, apiId: null } }), value => ({ ...value, target: { ...preset, presetName: false } }),
        value => ({ ...value, target: { ...preset, avatar: 'Ada.png' } }), value => ({ ...value, target: null }),
    ])('source Regex revoke rejects invalid exact-wire fields before the checkpoint', async change => {
        const before = bytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await revoke(change(args(character)))).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
    });

    test('source Regex revoke rejects accessor targets in both native entry points without invoking hooks', async () => {
        const hook = jest.fn(() => 'Ada.png'), target = Object.defineProperty({ type: 'character' }, 'avatar', { enumerable: true, get: hook });
        const input = args(target), before = bytes();
        expect(() => prepareRegexScopeRevocation(session, input.expectedRevision, target)).toThrow();
        expect(await revoke(input)).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(hook).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
    });

    test.each(['characterId', 'groupId', 'chatId', 'presetName', 'abort', 'revision', 'whole-plan'])('source Regex revoke rechecks %s around the awaited checkpoint', async field => {
        const entered = deferred(), resume = deferred(), input = args(character);
        service = newService({ async beforeCommit() { entered.release(); await resume.promise; if (field === 'whole-plan') throw new ApiError(409, 'conflict', 'Approved plan changed'); } });
        const pending = revoke(input); await entered.promise;
        if (field === 'abort') controller.abort();
        else if (field === 'revision') { const settings = stored(); settings.extension_settings.preset_allowed_regex.openai.push('Concurrent'); writeSettings(session.directories, settings); }
        else if (field !== 'whole-plan') selection = { ...selection, [field]: 'Changed' };
        const before = bytes(); resume.release();
        expect(await pending).toMatchObject({ dispatchAuthorized: false, error: { code: 'conflict' } }); expect(bytes()).toEqual(before);
    });

    test('source Regex revoke retains unrelated private writes during the awaited checkpoint', async () => {
        service = newService({ async beforeCommit() { const settings = stored(); settings.private_vendor.api_key = 'concurrent-secret'; writeSettings(session.directories, settings); } });
        expect(await revoke(args(character))).toMatchObject({ dispatchAuthorized: false, result: { fresh: true, requiresReview: true } });
        expect(stored().private_vendor.api_key).toBe('concurrent-secret'); expect(stored().extension_settings.character_allowed_regex).toEqual([]);
    });

    test('source Regex revoke stopped ownership at checkpoint cannot publish or replay', async () => {
        const entered = deferred(), resume = deferred(), input = args(character);
        service = newService({ async beforeCommit() { entered.release(); await resume.promise; } });
        const pending = revoke(input); await entered.promise; stopOwner(); const before = bytes(); resume.release();
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        service = newService(); expect(await revoke(input)).toEqual({ dispatchAuthorized: false, status: 'unknown' }); expect(bytes()).toEqual(before);
    });

    test('source Regex revoke duplicate no-op and pending receipts retire without replaying', async () => {
        const noop = args({ type: 'character', avatar: 'Missing.png' });
        await revoke(noop); expect(await revoke(noop)).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: false, requiresReview: false } });
        expect(await revoke(args(character), 'retired-noop-duplicate')).toMatchObject({ dispatchAuthorized: false, error: { code: 'conflict' } });
        const input = args(character); admitBrowserExecutionOperation(session, identity, { requestId: 'pending', operation: 'regex.source.revoke', args: input });
        const before = bytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await revoke(input, 'pending')).toEqual({ dispatchAuthorized: false, status: 'pending' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
        await expect(revoke({ ...input, target: preset }, 'pending')).rejects.toMatchObject({ code: 'conflict' });
    });

    test.each([false, true])('source Regex revoke uncertain publication afterRename=%s never replays', async afterRename => {
        const input = args(character), before = bytes(), rename = fs.renameSync; let publications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (String(destination) !== settingsFile()) return rename(source, destination);
            publications++; if (afterRename) rename(source, destination); throw new Error('Unconfirmed publication');
        });
        expect(await revoke(input)).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'unknown' } });
        fault.mockRestore(); const after = bytes();
        if (afterRename) expect(stored().extension_settings.character_allowed_regex).toEqual([]); else expect(after).toEqual(before);
        service = newService(); expect(await revoke(input)).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(publications).toBe(1); expect(bytes()).toEqual(after);
    });

    test('source Regex revoke lost terminal acknowledgement fences an already published removal', async () => {
        const input = args(character), rename = fs.renameSync; let published = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (String(destination) === settingsFile()) published = true;
            if (String(destination) === journal() && published) throw new Error('Lost acknowledgement');
            return result;
        });
        await expect(revoke(input)).rejects.toMatchObject({ code: 'unknown', retryable: false }); fault.mockRestore();
        const before = bytes(); service = newService(); expect(await revoke(input)).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(stored().extension_settings.character_allowed_regex).toEqual([]); expect(bytes()).toEqual(before);
    });

    test('source Regex revoke data denial never changes settings or read-only approval grants', async () => {
        stopOwner(); approve(['dom']); service = newService(); const before = bytes(), grant = readBrowserExecutionGrant(session);
        expect(await revoke(args(character))).toMatchObject({ dispatchAuthorized: false, error: { code: 'confirmation_required' } });
        expect(bytes()).toEqual(before); expect(readBrowserExecutionGrant(session)).toEqual(grant);
    });

    test.each([
        { type: 'preset', apiId: 'x'.repeat(257), presetName: 'ApprovedPreset' },
        { type: 'preset', apiId: 'openai', presetName: 'x'.repeat(513) },
    ])('source Regex revoke rejects oversized preset identities before publication', async target => {
        const before = bytes(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await revoke(args(target))).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(bytes()).toEqual(before);
    });

    test('source Regex revoke conflicting duplicate arguments fence a previously live no-op service', async () => {
        const noop = args({ type: 'character', avatar: 'Missing.png' }), before = bytes();
        expect(await revoke(noop)).toMatchObject({ result: { fresh: true, requiresReview: false } });
        await expect(revoke({ ...noop, target: character })).rejects.toMatchObject({ code: 'conflict' });
        expect(await revoke(args(character), 'after-invalid-duplicate')).toMatchObject({ dispatchAuthorized: false, error: { code: 'conflict' } });
        expect(bytes()).toEqual(before);
    });
});
