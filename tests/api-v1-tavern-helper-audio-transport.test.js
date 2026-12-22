import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { resolveChatPath, writeChat } from '../dist/src/headless/session.js';
import {
    ackNativeAudioPlayer,
    assertNativeAudioPlayer,
    clearNativeAudioPlayers,
    closeNativeAudioPlayer,
    invalidateNativeAudioPlayer,
    configureNativeAudioPlayer,
    dispatchNativeAudioCommand,
    dispatchNativeMessageSound,
    pollNativeAudioPlayer,
    readNativeAudioPlayerStatus,
    readNativeCurrentAudio,
    readNativeSourceAudio,
    registerNativeAudioPlayer,
} from '../dist/src/headless/tavern-helper-audio-transport.js';

let scratch;
let session;
const selection = { characterId: 'card', chatId: 'room' };
const groupSelection = { groupId: selection.characterId, chatId: selection.chatId };
const settings = { enabled: true, mode: 'repeat_all', muted: false, volume: 50 };
const configuration = () => ({
    enabled: true,
    bgm: { ...settings },
    ambient: { ...settings, mode: 'play_one_and_stop' },
    bgmPlaylist: [],
    ambientPlaylist: [],
});
const telemetry = () => ({
    bgm: { src: '', title: '', playing: false, progress: 0 },
    ambient: { src: '', title: '', playing: false, progress: 0 },
});

function makeSession(name = 'primary', handle = 'audio-owner') {
    const root = path.join(scratch, name);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const account = { handle, directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    writeChat(resolveChatPath(account, selection.characterId, selection.chatId), [{ chat_metadata: {}, user_name: 'Reader' }]);
    fs.writeFileSync(path.join(directories.groups, `${groupSelection.groupId}.json`), JSON.stringify({ name: 'Audio Group', members: ['card.png'], disabled_members: [], chat_id: groupSelection.chatId, chats: [groupSelection.chatId] }));
    fs.writeFileSync(path.join(directories.groupChats, `${groupSelection.chatId}.jsonl`), JSON.stringify({ name: 'Reader', mes: 'Headerless message zero' }));
    return account;
}

function registerFor(target, extra = {}, account = session, config = configuration()) {
    return registerNativeAudioPlayer(account, { ...target, ...extra }, config);
}
function register(extra = {}, account = session, config = configuration()) {
    return registerFor(selection, extra, account, config);
}
function registerGroup(extra = {}, account = session, config = configuration()) {
    return registerFor(groupSelection, extra, account, config);
}
function poll(registration, version = registration.configurationVersion, account = session, state = telemetry()) {
    return pollNativeAudioPlayer(account, { playerId: registration.playerId, telemetry: state, configurationVersion: version });
}
function ack(registration, command, ok, current = telemetry().bgm, extra = {}) {
    return ackNativeAudioPlayer(session, { playerId: registration.playerId, commandId: command.id, ok, current, ...extra });
}
function pauseCommand(assertActive = () => undefined, commit) {
    return dispatchNativeAudioCommand(session, selection, { action: 'pause', channel: 'bgm' }, assertActive, commit);
}

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'native-audio-transport-'));
    clearNativeAudioPlayers();
    session = makeSession();
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    clearNativeAudioPlayers();
    fs.rmSync(scratch, { recursive: true, force: true });
});

describe('fixed source notification transport', () => {
    test('requires the exact account and selected chat and cannot accept a caller-chosen sound', async () => {
        await expect(dispatchNativeMessageSound(session, selection, () => {})).rejects.toMatchObject({ status: 501, code: 'unsupported' });
        register();
        await expect(dispatchNativeMessageSound(makeSession('foreign', 'foreign'), selection, () => {})).rejects.toMatchObject({ code: 'unsupported' });
        await expect(dispatchNativeMessageSound(session, groupSelection, () => {})).rejects.toMatchObject({ code: 'conflict' });
        await expect(dispatchNativeMessageSound(session, { ...selection, chatId: 'other' }, () => {})).rejects.toMatchObject({ code: 'conflict' });
        expect(() => dispatchNativeAudioCommand(session, selection, { action: 'message-sound', sound: 'data:audio/mpeg;base64,AQID' }, () => {})).toThrow(expect.objectContaining({ code: 'validation' }));
    });
    test('delivers original packaged bytes once and ignores notification current for both channel states', async () => {
        const registration = register(), observed = { ...telemetry(), bgm: { src: '/music.ogg', title: 'Music', playing: true, progress: 42 } };
        poll(registration, 1, session, observed);
        const pending = dispatchNativeMessageSound(session, selection, () => {}), command = poll(registration, 1, session, observed).commands[0];
        expect(Object.keys(command).sort()).toEqual(['action', 'id', 'sound']); expect(command.action).toBe('message-sound');
        expect(Buffer.from(command.sound.slice('data:audio/mpeg;base64,'.length), 'base64')).toEqual(fs.readFileSync(new URL('../default/content/source-sounds/message.mp3', import.meta.url)));
        expect(poll(registration, 1, session, observed).commands).toEqual([]);
        const fakeCurrent = { src: '/must-not-replace-music.ogg', title: 'Not music', playing: false, progress: 0 };
        expect(ack(registration, command, true, fakeCurrent)).toEqual({ acknowledged: true }); await expect(pending).resolves.toBeUndefined();
        for (const channel of ['bgm', 'ambient']) {
            expect(readNativeCurrentAudio(session, selection, channel)).toEqual(observed[channel]);
            expect(readNativeSourceAudio(session, selection, channel)).toEqual(observed[channel]);
        }
        expect(ack(registration, command, true, fakeCurrent)).toEqual({ acknowledged: true });
        expect(() => ack(registration, command, false, fakeCurrent)).toThrow(expect.objectContaining({ code: 'conflict' }));
    });
    test('a device refusal remains a failed receipt and exact repeats are observation only', async () => {
        const registration = register(), pending = dispatchNativeMessageSound(session, selection, () => {}), command = poll(registration).commands[0];
        ack(registration, command, false); await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(ack(registration, command, false)).toEqual({ acknowledged: true }); expect(poll(registration).commands).toEqual([]);
    });
    test.each(['before dispatch', 'after dispatch'])('rechecks lifecycle %s and never treats an uncertain sound as success', async phase => {
        const registration = register(); let active = true;
        const pending = dispatchNativeMessageSound(session, selection, () => { if (!active) throw Error('lost owner'); });
        if (phase === 'before dispatch') {
            active = false; expect(poll(registration).commands).toEqual([]); await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        } else {
            const command = poll(registration).commands[0]; active = false;
            expect(() => ack(registration, command, true)).toThrow(expect.objectContaining({ code: 'conflict' }));
            await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        }
    });
    test.each([false, true])('notification deadlines distinguish delivered=%s without retry', async delivered => {
        jest.useFakeTimers(); const registration = register(), pending = dispatchNativeMessageSound(session, selection, () => {});
        const outcome = expect(pending).rejects.toMatchObject({ code: delivered ? 'unknown' : 'conflict' });
        if (delivered) expect(poll(registration).commands[0].action).toBe('message-sound');
        await jest.advanceTimersByTimeAsync(8000); await outcome; expect(poll(registration).commands).toEqual([]);
    });
    test('shares queue bounds with music and cannot displace or replay accepted work', async () => {
        const registration = register(), pending = Array.from({ length: 16 }, () => dispatchNativeMessageSound(session, selection, () => {}));
        const outcomes = pending.map(item => expect(item).rejects.toMatchObject({ code: 'conflict' }));
        await expect(dispatchNativeMessageSound(session, selection, () => {})).rejects.toMatchObject({ code: 'conflict' });
        closeNativeAudioPlayer(session, { playerId: registration.playerId }); await Promise.all(outcomes);
    });
});

describe('native audio transport broker', () => {
    test('fences account identity and selection and requires explicit disconnected replacement', () => {
        const first = register();
        expect(readNativeAudioPlayerStatus(session)).toMatchObject({ connected: true, selection });
        expect(() => register()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));

        const anotherRoot = makeSession('other-root', session.handle);
        expect(readNativeAudioPlayerStatus(anotherRoot)).toEqual({ connected: false });
        expect(() => assertNativeAudioPlayer(anotherRoot, selection)).toThrow(expect.objectContaining({ status: 501, code: 'unsupported' }));
        expect(() => assertNativeAudioPlayer(session, { characterId: 'different', chatId: selection.chatId })).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));

        closeNativeAudioPlayer(session, { playerId: first.playerId });
        expect(() => register()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        const replacement = register({ replaceDisconnected: true });
        expect(replacement.playerId).not.toBe(first.playerId);
        expect(replacement.configurationVersion).toBe(1);
    });

    test('validates selection and hostile JSON before creating a lease', () => {
        expect(() => register({ characterId: '../outside' })).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        const hostile = { chatId: selection.chatId };
        let getterRan = false;
        Object.defineProperty(hostile, 'characterId', { enumerable: true, get() { getterRan = true; return selection.characterId; } });
        expect(() => registerNativeAudioPlayer(session, hostile, configuration())).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        expect(getterRan).toBe(false);
        expect(readNativeAudioPlayerStatus(session)).toEqual({ connected: false });

        const unsafe = configuration();
        unsafe.bgmPlaylist = [{ title: 'bad', url: 'javascript:alert(1)' }];
        expect(() => register({}, session, unsafe)).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        expect(readNativeAudioPlayerStatus(session)).toEqual({ connected: false });
    });
    test('registers only one exact attached group target', () => {
        for (const target of [
            { ...selection, groupId: groupSelection.groupId },
            { chatId: groupSelection.chatId },
            { characterId: selection.characterId, groupId: undefined, chatId: selection.chatId },
            { groupId: '../outside', chatId: groupSelection.chatId },
        ]) {
            expect(() => registerNativeAudioPlayer(session, target, configuration())).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        }
        expect(() => registerFor({ groupId: 'unattached', chatId: groupSelection.chatId })).toThrow();
        expect(readNativeAudioPlayerStatus(session)).toEqual({ connected: false });

        const registration = registerGroup();
        expect(registration.selection).toEqual(groupSelection);
        expect(readNativeAudioPlayerStatus(session)).toMatchObject({ connected: true, selection: groupSelection });
        expect(() => assertNativeAudioPlayer(session, selection)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
    });

    test('retires a delivered group lease on same-id character switch without replay', async () => {
        const registration = registerGroup();
        const pending = dispatchNativeAudioCommand(session, groupSelection, { action: 'pause', channel: 'bgm' }, () => undefined);
        expect(poll(registration).commands).toHaveLength(1);
        configureNativeAudioPlayer(session, { selection, playlist: { bgm: [{ title: 'Character only', url: '/character.ogg' }], ambient: [] } });
        expect(readNativeAudioPlayerStatus(session)).toMatchObject({ connected: true, selection: groupSelection });
        expect(poll(registration).configurationVersion).toBe(1);
        invalidateNativeAudioPlayer(session);
        expect(readNativeAudioPlayerStatus(session)).toMatchObject({ connected: false, selection: groupSelection });
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(() => poll(registration)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(() => register()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));

        const replacement = register({ replaceDisconnected: true });
        expect(replacement.selection).toEqual(selection);
        expect(poll(replacement).commands).toEqual([]);
        expect(readNativeSourceAudio(session, groupSelection, 'bgm')).toEqual(telemetry().bgm);
    });

    test('keeps group receipts exact and expires the group lease explicitly', async () => {
        let now = 3_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const registration = registerGroup();
        const pending = dispatchNativeAudioCommand(session, groupSelection, { action: 'pause', channel: 'bgm' }, () => undefined);
        const command = poll(registration).commands[0];
        const actual = { src: '/group.ogg', title: 'Group', playing: false, progress: 12 };
        expect(ack(registration, command, true, actual)).toEqual({ acknowledged: true });
        await expect(pending).resolves.toBeUndefined();
        expect(ack(registration, command, true, actual)).toEqual({ acknowledged: true });
        expect(() => ack(registration, command, true, { ...actual, progress: 13 })).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(readNativeCurrentAudio(session, groupSelection, 'bgm')).toEqual(actual);

        now += 10_001;
        expect(readNativeAudioPlayerStatus(session)).toMatchObject({ connected: false, selection: groupSelection });
        expect(() => poll(registration)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(() => registerGroup()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(registerGroup({ replaceDisconnected: true }).selection).toEqual(groupSelection);
    });

    test('rejects unsafe play URLs before persistence or dispatch', () => {
        const registration = register();
        const commit = jest.fn();
        expect(() => dispatchNativeAudioCommand(session, selection, {
            action: 'play', channel: 'bgm', track: { title: 'Unsafe', url: 'data:audio/wav;base64,AAAA' },
        }, () => undefined, commit)).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        expect(commit).not.toHaveBeenCalled();
        expect(poll(registration).commands).toEqual([]);
    });

    test('load selects paused and returns real receipt without playlist persistence', async () => {
        const registration = register();
        const track = { title: 'Loaded', url: '/loaded.wav' };
        const pending = dispatchNativeAudioCommand(session, selection, { action: 'load', channel: 'bgm', track }, () => {});
        expect(readNativeSourceAudio(session, selection, 'bgm')).toMatchObject({ src: track.url, playing: false, progress: 0 });
        const command = poll(registration).commands[0]; expect(command).toMatchObject({ action: 'load', track });
        ack(registration, command, true, { src: track.url, title: track.title, playing: false, progress: 0 }); await pending;
        expect(poll(registration).commands).toEqual([]);
    });
    test.each([0, 50, 100])('seek %s observes real receipts without changing pending playback state or replaying', async progress => {
        const registration = register();
        const before = { src: '/track.ogg', title: 'Track', playing: true, progress: 25 };
        poll(registration, 1, session, { ...telemetry(), bgm: before });
        const pending = dispatchNativeAudioCommand(session, selection, { action: 'seek', channel: 'bgm', progress }, () => {});
        expect(readNativeSourceAudio(session, selection, 'bgm')).toMatchObject({ playing: true, progress: 25 });
        const command = poll(registration).commands[0];
        expect(command).toMatchObject({ action: 'seek', progress }); expect(poll(registration).commands).toEqual([]);
        const actual = { ...before, progress };
        ack(registration, command, true, actual); await pending;
        expect(readNativeCurrentAudio(session, selection, 'bgm')).toEqual(actual);
        expect(ack(registration, command, true, actual)).toEqual({ acknowledged: true });
        expect(() => ack(registration, command, true, before)).toThrow(expect.objectContaining({ code: 'conflict' }));
    });
    test('rejects malformed seek and unrelated progress before dispatch', () => {
        const registration = register();
        for (const command of [
            ...[undefined, null, '50', -1, 101, NaN, Infinity].map(progress => ({ action: 'seek', channel: 'bgm', progress })),
            { action: 'seek', channel: 'bgm', progress: 50, track: { title: '', url: '/x' } },
            ...['play', 'pause', 'resume'].map(action => ({ action, channel: 'bgm', progress: 50 })),
        ]) expect(() => dispatchNativeAudioCommand(session, selection, command, () => {})).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(poll(registration).commands).toEqual([]);
    });
    test.each(['before delivery', 'before receipt'])('seek fences ownership %s', async phase => {
        const registration = register(); let active = true;
        const pending = dispatchNativeAudioCommand(session, selection, { action: 'seek', channel: 'bgm', progress: 50 }, () => { if (!active) throw Error('retired'); });
        const command = phase === 'before receipt' ? poll(registration).commands[0] : null;
        active = false;
        if (command) expect(() => ack(registration, command, true)).toThrow(expect.objectContaining({ code: 'conflict' }));
        else expect(poll(registration).commands).toEqual([]);
        await expect(pending).rejects.toMatchObject({ code: command ? 'unknown' : 'conflict' });
    });

    test('renews a ten-second lease only on valid polls and requires explicit reconnection after expiry', () => {
        let now = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const first = register();
        expect(first.expiresAt).toBe(now + 10_000);
        poll(first);
        expect(readNativeAudioPlayerStatus(session).connected).toBe(true);
        now += 10_001;
        expect(readNativeAudioPlayerStatus(session).connected).toBe(false);
        expect(() => poll(first)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(() => register()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        const second = register({ replaceDisconnected: true });
        expect(second.playerId).not.toBe(first.playerId);
    });

    test('does not redispatch delivered commands and accepts only exact duplicate receipts', async () => {
        const registration = register();
        const pending = pauseCommand();
        const firstPoll = poll(registration);
        expect(firstPoll.commands).toHaveLength(1);
        const command = firstPoll.commands[0];
        expect(command).toMatchObject({ action: 'pause', channel: 'bgm' });
        expect(poll(registration).commands).toEqual([]);

        const actual = { src: '/music.ogg', title: 'Music', playing: false, progress: 24 };
        expect(ack(registration, command, true, actual)).toEqual({ acknowledged: true });
        await expect(pending).resolves.toBeUndefined();
        expect(ack(registration, command, true, actual)).toEqual({ acknowledged: true });
        expect(() => ack(registration, command, false, actual)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(readNativeCurrentAudio(session, selection, 'bgm')).toEqual(actual);
        expect(poll(registration).commands).toEqual([]);
    });

    test('rejects nacks but records exact duplicate receipts idempotently', async () => {
        const registration = register();
        const pending = pauseCommand();
        const command = poll(registration).commands[0];
        const current = { src: '', title: '', playing: false, progress: 0 };
        const receipt = { error: 'The media action failed.' };
        expect(ack(registration, command, false, current, receipt)).toEqual({ acknowledged: true });
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(ack(registration, command, false, current, receipt)).toEqual({ acknowledged: true });
        expect(() => ack(registration, command, false, current, { error: 'different result' })).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
    });

    test('invalidates only the requested account and rejects its in-flight outcome', async () => {
        const registration = register();
        const other = makeSession('other-account', 'other-handle');
        const otherRegistration = register({}, other);
        const pending = pauseCommand();
        poll(registration);
        invalidateNativeAudioPlayer(session);
        expect(readNativeAudioPlayerStatus(session).connected).toBe(false);
        expect(readNativeAudioPlayerStatus(other).connected).toBe(true);
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(() => poll(registration)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(() => register()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(register({ replaceDisconnected: true }).playerId).not.toBe(registration.playerId);
        expect(otherRegistration.playerId).toBeDefined();
    });

    test('rejects invalid telemetry and acknowledgements without consuming queued work', async () => {
        const registration = register();
        const pending = pauseCommand();
        const invalidTelemetry = telemetry();
        invalidTelemetry.bgm.src = 'data:audio/wav;base64,AAAA';
        expect(() => poll(registration, 1, session, invalidTelemetry)).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        const delivered = poll(registration);
        expect(delivered.commands).toHaveLength(1);
        const command = delivered.commands[0];
        expect(() => ack(registration, command, true, { src: 'javascript:bad', title: '', playing: false, progress: 0 })).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        const current = { src: '', title: '', playing: false, progress: 0 };
        ack(registration, command, true, current);
        await expect(pending).resolves.toBeUndefined();
    });

    test('serves recoverable configuration snapshots without replaying commands', async () => {
        const registration = register();
        const pending = pauseCommand();
        const first = poll(registration, 1);
        expect(first.commands).toHaveLength(1);
        const updatedSettings = { enabled: false, bgm: { ...settings, enabled: false }, ambient: { ...settings, mode: 'play_one_and_stop' } };
        configureNativeAudioPlayer(session, { settings: updatedSettings });
        const lostResponse = poll(registration, 1);
        expect(lostResponse.commands).toEqual([]);
        expect(lostResponse.configurationVersion).toBe(2);
        expect(lostResponse.configuration.enabled).toBe(false);
        expect(poll(registration, 1).configuration).toEqual(lostResponse.configuration);
        expect(poll(registration, 2).configuration).toBeUndefined();
        const current = { src: '', title: '', playing: false, progress: 0 };
        ack(registration, first.commands[0], true, current);
        await expect(pending).resolves.toBeUndefined();

        configureNativeAudioPlayer(session, {
            selection: { characterId: 'elsewhere', chatId: selection.chatId },
            playlist: { bgm: [{ title: 'not applied', url: '/not-applied.ogg' }], ambient: [] },
        });
        expect(poll(registration, 2).configurationVersion).toBe(2);
    });

    test('disconnects if committed playlist metadata cannot be represented safely for a connected player', async () => {
        const registration = register();
        const pending = pauseCommand();
        const command = poll(registration).commands[0];
        expect(() => configureNativeAudioPlayer(session, {
            selection,
            playlist: { bgm: [{ title: 'unsafe committed item', url: 'javascript:bad' }], ambient: [] },
        })).not.toThrow();
        expect(readNativeAudioPlayerStatus(session).connected).toBe(false);
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(() => poll(registration)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(command).toBeDefined();
    });

    test('checks the lifecycle guard before queueing and before poll dispatch', async () => {
        const registration = register();
        let active = false;
        await expect(pauseCommand(() => { if (!active) throw new Error('disposed'); })).rejects.toMatchObject({ code: 'conflict' });
        expect(poll(registration).commands).toEqual([]);

        active = true;
        const pending = pauseCommand(() => { if (!active) throw new Error('disposed'); });
        active = false;
        expect(poll(registration).commands).toEqual([]);
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        const skippedCommit = jest.fn();
        await expect(pauseCommand(() => { throw new Error('disposed'); }, skippedCommit)).rejects.toMatchObject({ code: 'conflict' });
        expect(skippedCommit).not.toHaveBeenCalled();
    });
    test('checks the lifecycle guard before recording an acknowledgement', async () => {
        const registration = register();
        let active = true;
        const pending = pauseCommand(() => { if (!active) throw new Error('disposed'); });
        const command = poll(registration).commands[0];
        active = false;
        const changed = { src: '/later.ogg', title: 'Later', playing: true, progress: 55 };
        expect(() => ack(registration, command, true, changed)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readNativeCurrentAudio(session, selection, 'bgm')).toEqual(telemetry().bgm);
    });


    test('runs the synchronous commit only after guards and capacity checks, and queues nothing on failure', async () => {
        const registration = register();
        const commit = jest.fn();
        const pending = pauseCommand(() => undefined, commit);
        expect(commit).toHaveBeenCalledTimes(1);
        const command = poll(registration).commands[0];
        const failure = new Error('persistence failed');
        const rejected = pauseCommand(() => undefined, () => { throw failure; });
        await expect(rejected).rejects.toBe(failure);
        expect(poll(registration).commands).toEqual([]);
        ack(registration, command, true);
        await expect(pending).resolves.toBeUndefined();
    });

    test('rejects delivered disconnect/timeout as unknown and bounds the queue at sixteen', async () => {
        const registration = register();
        const pending = pauseCommand();
        const command = poll(registration).commands[0];
        closeNativeAudioPlayer(session, { playerId: registration.playerId });
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(command).toBeDefined();

        const replacement = register({ replaceDisconnected: true });
        jest.useFakeTimers();
        const timeoutPending = pauseCommand();
        const timeoutOutcome = expect(timeoutPending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        const timedOutCommand = poll(replacement).commands[0];
        await jest.advanceTimersByTimeAsync(8_000);
        await timeoutOutcome;
        expect(poll(replacement).commands).toEqual([]);
        expect(timedOutCommand).toBeDefined();

        const queued = Array.from({ length: 16 }, () => pauseCommand());
        const outcomes = queued.map(item => expect(item).rejects.toMatchObject({ code: 'conflict' }));
        const overflowCommit = jest.fn();
        const overflow = pauseCommand(() => undefined, overflowCommit);
        await expect(overflow).rejects.toMatchObject({ code: 'conflict' });
        expect(overflowCommit).not.toHaveBeenCalled();
        clearNativeAudioPlayers();
        await Promise.all(outcomes);
        expect(readNativeAudioPlayerStatus(session)).toEqual({ connected: false });
    });

    test('returns only telemetry observed within the freshness window', () => {
        let now = 2_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const registration = register();
        const observed = { bgm: { src: '/song.ogg', title: 'Song', playing: true, progress: 37 }, ambient: telemetry().ambient };
        expect(() => readNativeCurrentAudio(session, selection, 'bgm')).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        poll(registration, 1, session, observed);
        expect(readNativeCurrentAudio(session, selection, 'bgm')).toEqual(observed.bgm);
        now += 3_001;
        expect(() => readNativeCurrentAudio(session, selection, 'bgm')).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(() => readNativeCurrentAudio(session, selection, 'ambient')).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
    });

    test('invalidates only one account and rejects its in-flight command', async () => {
        const registration = register();
        const other = makeSession('other-account', 'other-handle');
        const otherRegistration = register({}, other);
        const pending = pauseCommand();
        poll(registration);
        invalidateNativeAudioPlayer(session);
        expect(readNativeAudioPlayerStatus(session).connected).toBe(false);
        expect(readNativeAudioPlayerStatus(other).connected).toBe(true);
        await expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(() => poll(registration)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(() => register()).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(register({ replaceDisconnected: true }).playerId).not.toBe(registration.playerId);
        expect(otherRegistration.playerId).toBeDefined();
    });

    test('cleanup rejects queued promises and clears all registration state', async () => {
        register();
        const queued = pauseCommand();
        const outcome = expect(queued).rejects.toMatchObject({ code: 'conflict' });
        clearNativeAudioPlayers();
        await outcome;
        expect(readNativeAudioPlayerStatus(session)).toEqual({ connected: false });
        await expect(pauseCommand()).rejects.toMatchObject({ status: 501, code: 'unsupported' });
    });
});
