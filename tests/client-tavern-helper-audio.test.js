import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../client/lib/tavern-helper-audio.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const audio = {};
new Function('exports', outputText)(audio);
const BASE = 'http://127.0.0.1:8000/';
const ROOT = '/tavern-helper/audio/player';
const selection = { characterId: 'character', chatId: 'conversation' };
const groupSelection = { groupId: 'character', chatId: 'conversation' };
const first = { title: 'First', url: '/user/audio/first.wav' };
const second = { title: 'Second', url: 'https://audio.example/second.wav' };
const configuration = () => ({ enabled: true, bgm: { enabled: true, mode: 'repeat_all', muted: false, volume: 50 }, ambient: { enabled: true, mode: 'play_one_and_stop', muted: true, volume: 25 }, bgmPlaylist: [{ ...first }, { ...second }], ambientPlaylist: [] });

// Only injected test media is simulated. Production receives three distinct real <audio> elements.
class TestMedia {
    src = '';
    currentTime = 0;
    duration = 200;
    seeking = false;
    paused = true;
    ended = false;
    volume = 1;
    muted = false;
    controls = true;
    preload = '';
    listeners = new Map();
    get currentSrc() { return this.src; }
    play = jest.fn(() => { this.paused = false; this.ended = false; this.emit('play'); return Promise.resolve(); });
    pause = jest.fn(() => { this.paused = true; this.emit('pause'); });
    load = jest.fn(() => { this.currentTime = 0; this.paused = true; this.ended = false; });
    getAttribute(name) { return name === 'src' && this.src ? this.src : null; }
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    addEventListener(name, callback) { if (!this.listeners.has(name)) this.listeners.set(name, new Set()); this.listeners.get(name).add(callback); }
    removeEventListener(name, callback) { this.listeners.get(name)?.delete(callback); }
    emit(name) { for (const callback of this.listeners.get(name) ?? []) callback(); }
    finish() { this.currentTime = this.duration; this.paused = true; this.ended = true; this.emit('ended'); }
}
function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

let controllers;
beforeEach(() => { jest.useFakeTimers({ now: 1000 }); controllers = []; });
afterEach(async () => { for (const controller of controllers) controller.dispose(); await Promise.resolve(); jest.useRealTimers(); });
function fixture(config = configuration(), selected = selection) {
    const media = { bgm: new TestMedia(), ambient: new TestMedia() };
    const messageSound = new TestMedia();
    const replies = [];
    let serverVersion = 1;
    const registration = () => ({ playerId: 'player', selection: selected, expiresAt: Date.now() + 10000, pollIntervalMs: 500, configurationVersion: 1, configuration: config });
    const reply = (commands = [], extra = {}) => ({ playerId: 'player', expiresAt: Date.now() + 10000, configurationVersion: serverVersion, commands, ...extra });
    const api = jest.fn(async (path, init) => {
        if (path === ROOT && init.method === 'POST') return registration();
        if (path === ROOT && init.method === 'DELETE') return { closed: true };
        if (path === ROOT + '/ack') return { acknowledged: true };
        if (path === ROOT + '/poll') {
            const next = replies.shift();
            return typeof next === 'function' ? next() : next ?? reply();
        }
        throw new Error('Unexpected resource');
    });
    const controller = audio.createTavernHelperAudioController({ api, media, messageSound, selection: selected, baseUrl: BASE, random: () => 0.99 });
    controllers.push(controller);
    return { controller, api, media, messageSound, replies, registration, reply, changeVersion: value => { serverVersion = value; }, receipts: () => api.mock.calls.filter(([path]) => path === ROOT + '/ack').map(([, init]) => JSON.parse(init.body)), polls: () => api.mock.calls.filter(([path]) => path === ROOT + '/poll').map(([, init]) => JSON.parse(init.body)) };
}
async function tick(ms = 0) { await jest.advanceTimersByTimeAsync(ms); }

describe('strict native audio protocol', () => {
    test.each([null, [], {}, { ...configuration(), enabled: 'yes' }, { ...configuration(), bgm: { ...configuration().bgm, volume: NaN } }, { ...configuration(), ambient: { ...configuration().ambient, mode: 'unknown' } }, { ...configuration(), bgmPlaylist: [{ title: 'x', url: 'javascript:alert(1)' }] }, { ...configuration(), bgmPlaylist: Array(257).fill(first) }, { ...configuration(), future: true }])('rejects malformed configuration %#', value => {
        expect(() => audio.parseTavernHelperAudioConfiguration(value, BASE)).toThrow('invalid');
    });
    test.each(['javascript:alert(1)', 'data:audio/wav;base64,AAAA', 'blob:https://audio.example/id', 'file:///etc/passwd', 'ftp://audio.example/file', 'https://user:secret@audio.example/file', '//user:secret@audio.example/file', '/\\audio.example/file', '\nhttps://audio.example/file', 'https://audio.example/\u0000file', 'https://audio.example/' + 'x'.repeat(8192)])('refuses unsafe media URLs: %s', value => {
        expect(() => audio.resolveTavernHelperAudioUrl(value, BASE)).toThrow('invalid');
    });
    test.each([['/user/audio/a.wav', BASE + 'user/audio/a.wav'], ['audio/a.wav', BASE + 'audio/a.wav'], ['https://audio.example/file.wav?download=1', 'https://audio.example/file.wav?download=1']])('resolves allowed URL %s against captured server', (value, expected) => {
        expect(audio.resolveTavernHelperAudioUrl(value, BASE)).toBe(expected);
    });
    test('checks registration identity, lease and explicit configuration version', () => {
        const f = fixture(), valid = f.registration();
        expect(audio.parseTavernHelperAudioRegistration(valid, selection, BASE).configurationVersion).toBe(1);
        for (const patch of [{ selection: { ...selection, chatId: 'other' } }, { expiresAt: Date.now() }, { configurationVersion: undefined }, { configurationVersion: 2 }, { playerId: 'not/an/id' }, { pollIntervalMs: 1 }]) {
            expect(() => audio.parseTavernHelperAudioRegistration({ ...valid, ...patch }, selection, BASE)).toThrow('invalid');
        }
    });
    test.each(['Checkpoint', 'Branch'])('accepts %s chats without accepting chat markers in participant IDs', marker => {
        const registration = fixture().registration();
        const chatId = `Story - ${marker} #1 - ${marker} #2`;
        for (const selected of [{ ...selection, chatId }, { ...groupSelection, chatId }]) {
            expect(audio.parseTavernHelperAudioRegistration({ ...registration, selection: selected }, selected, BASE).selection).toEqual(selected);
        }
        for (const selected of [{ ...selection, chatId: 'Story #1' }, { characterId: chatId, chatId }, { groupId: chatId, chatId }]) {
            expect(() => audio.parseTavernHelperAudioRegistration({ ...registration, selection: selected }, selected, BASE)).toThrow('invalid');
        }
    });
    test('accepts an exclusive group registration and rejects same-string cross-kind identity', () => {
        const f = fixture(), valid = { ...f.registration(), selection: groupSelection };
        expect(audio.parseTavernHelperAudioRegistration(valid, groupSelection, BASE).selection).toEqual(groupSelection);
        expect(() => audio.parseTavernHelperAudioRegistration(valid, { characterId: groupSelection.groupId, chatId: groupSelection.chatId }, BASE)).toThrow('invalid');
        for (const selected of [
            { characterId: 'character', groupId: groupSelection.groupId, chatId: groupSelection.chatId },
            { chatId: groupSelection.chatId },
            { groupId: '../unsafe', chatId: groupSelection.chatId },
            { groupId: 123, chatId: groupSelection.chatId },
            { groupId: groupSelection.groupId, chatId: 17 },
            { groupId: '  ', chatId: groupSelection.chatId },
            { groupId: 'character\n', chatId: groupSelection.chatId },
        ]) {
            expect(() => audio.parseTavernHelperAudioRegistration({ ...valid, selection: selected }, groupSelection, BASE)).toThrow('invalid');
        }
    });
    test('requires changed-version configuration and rejects unknown, duplicate or malformed commands', () => {
        const f = fixture(), resume = { id: 'one', channel: 'bgm', action: 'resume' };
        expect(audio.parseTavernHelperAudioPoll(f.reply([resume]), 'player', 1, BASE).commands).toEqual([resume]);
        for (const value of [f.reply([], { configurationVersion: 2 }), f.reply([], { configurationVersion: 0 }), f.reply([], { playerId: 'other' }), f.reply([resume, resume]), f.reply([{ ...resume, action: 'play' }]), f.reply([{ ...resume, action: 'delete' }]), f.reply([{ ...resume, channel: 'other' }]), f.reply([{ ...resume, track: first }]), f.reply([{ ...resume, extra: true }])]) {
            expect(() => audio.parseTavernHelperAudioPoll(value, 'player', 1, BASE)).toThrow('invalid');
        }
    });
    test.each([undefined, null, '50', -1, 101, NaN, Infinity])('rejects invalid seek percentage %s', progress => {
        const f = fixture();
        expect(() => audio.parseTavernHelperAudioPoll(f.reply([{ id: 'seek', action: 'seek', channel: 'bgm', progress }]), 'player', 1, BASE)).toThrow('invalid');
    });
    test('rejects seek tracks and progress on other commands', () => {
        const f = fixture();
        for (const command of [{ action: 'seek', progress: 50, track: first }, { action: 'pause', progress: 0 }, { action: 'resume', progress: 0 }, { action: 'play', track: first, progress: 0 }]) {
            expect(() => audio.parseTavernHelperAudioPoll(f.reply([{ id: 'bad', channel: 'bgm', ...command }]), 'player', 1, BASE)).toThrow('invalid');
        }
    });
});

describe('source message sound consumer', () => {
    const sound = 'data:audio/mpeg;base64,AQIDBA==';
    const notification = (id = 'notification') => ({ id, action: 'message-sound', sound });
    test.each([
        { ...notification(), channel: 'bgm' }, { ...notification(), track: first }, { ...notification(), sound: first.url },
        { ...notification(), sound: 'data:audio/wav;base64,AQIDBA==' }, { ...notification(), sound: 'data:audio/mpeg;base64,' },
        { ...notification(), sound: 'data:audio/mpeg;base64,AB==' }, { ...notification(), sound: 'data:audio/mpeg;base64,AAAA\n' },
        { ...notification(), sound: 'data:audio/mpeg;base64,' + 'A'.repeat(16384) }, { ...notification(), sound: null },
    ])('rejects malformed notification payload %# without selecting media', value => {
        const f = fixture();
        expect(() => audio.parseTavernHelperAudioPoll(f.reply([value]), 'player', 1, BASE)).toThrow('invalid');
        expect(f.messageSound.src).toBe(''); expect(f.messageSound.play).not.toHaveBeenCalled();
    });
    test('bypasses disabled background channels, forces source volume and restarts without changing background state', async () => {
        const config = configuration(); config.enabled = false; config.bgm.enabled = false; config.ambient.enabled = false;
        const f = fixture(config); f.messageSound.muted = true; f.messageSound.volume = 0;
        expect(f.messageSound.src).toBe(''); expect(f.messageSound.play).not.toHaveBeenCalled();
        f.replies.push(f.reply([notification('first')])); await f.controller.connect(); await tick();
        expect(f.messageSound.src).toBe(sound); expect(f.messageSound.volume).toBe(0.8); expect(f.messageSound.muted).toBe(false);
        expect(f.messageSound.paused).toBe(false); expect(f.messageSound.controls).toBe(false);
        expect(f.receipts()).toEqual([{ playerId: 'player', commandId: 'first', ok: true, current: { src: '', title: '', playing: false, progress: 0 } }]);
        const telemetry = f.controller.getTelemetry(); f.messageSound.currentTime = 0.5;
        f.replies.push(f.reply([notification('second')])); await tick(500);
        expect(f.messageSound.currentTime).toBe(0); expect(f.messageSound.play).toHaveBeenCalledTimes(2); expect(f.messageSound.load).toHaveBeenCalledTimes(1);
        expect(f.controller.getTelemetry()).toEqual(telemetry); expect(f.media.bgm.play).not.toHaveBeenCalled(); expect(f.media.ambient.play).not.toHaveBeenCalled();
    });
    test('does not pause, restart or overwrite playing music', async () => {
        const f = fixture(); f.replies.push(f.reply([{ id: 'music', action: 'resume', channel: 'bgm' }])); await f.controller.connect(); await tick();
        f.media.bgm.currentTime = 32; const before = f.controller.getTelemetry(), pauses = f.media.bgm.pause.mock.calls.length;
        f.replies.push(f.reply([notification()])); await tick(500);
        expect(f.controller.getTelemetry()).toEqual(before); expect(f.media.bgm.paused).toBe(false); expect(f.media.bgm.currentTime).toBe(32);
        expect(f.media.bgm.pause).toHaveBeenCalledTimes(pauses); expect(f.media.bgm.play).toHaveBeenCalledTimes(1);
    });
    test('awaits actual play acceptance and reports safe failure on rejection', async () => {
        const f = fixture(), gate = deferred(); f.messageSound.play.mockImplementationOnce(() => gate.promise);
        f.replies.push(f.reply([notification()])); await f.controller.connect(); await tick(); expect(f.receipts()).toEqual([]);
        gate.reject(new Error('private-device-error?token=hidden')); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: false, error: 'Audio playback failed. Check browser playback permission and the audio file.' })]);
        expect(JSON.stringify(f.receipts())).not.toContain('hidden'); expect(f.messageSound.paused).toBe(true);
    });
    test.each(['timeout', 'disconnect', 'lease'])('%s clears notification playback and fences a late play result', async mode => {
        const f = fixture(), gate = deferred(); f.messageSound.play.mockImplementationOnce(() => gate.promise.then(() => { f.messageSound.paused = false; }));
        f.replies.push(f.reply([notification()])); await f.controller.connect(); await tick();
        if (mode === 'timeout') await tick(5000);
        else if (mode === 'disconnect') await f.controller.disconnect();
        else { const stalled = deferred(); f.replies.push(() => stalled.promise); await tick(10500); }
        gate.resolve(); await tick(); expect(f.messageSound.paused).toBe(true);
        if (mode !== 'disconnect') expect(f.receipts()).toEqual([expect.objectContaining({ ok: false })]);
        else expect(f.receipts()).toEqual([]);
        if (mode !== 'timeout') expect(f.messageSound.src).toBe('');
    });
    test('a superseded notification does not stop the newer sound', async () => {
        const f = fixture(), gate = deferred(); f.messageSound.play.mockImplementationOnce(() => gate.promise.then(() => { f.messageSound.paused = false; }));
        f.replies.push(f.reply([notification('early'), notification('later')])); await f.controller.connect(); await tick();
        gate.resolve(); await tick(); expect(f.messageSound.paused).toBe(false); expect(f.messageSound.play).toHaveBeenCalledTimes(2);
        expect(f.receipts()).toEqual([expect.objectContaining({ commandId: 'early', ok: false }), expect.objectContaining({ commandId: 'later', ok: true })]);
    });
    test.each(['duplicate', 'lost receipt'])('%s stops and clears notification without automatic replay', async mode => {
        const f = fixture(), original = f.api.getMockImplementation();
        if (mode === 'lost receipt') f.api.mockImplementation(async (path, init) => { if (path.endsWith('/ack')) throw Error('lost receipt'); return original(path, init); });
        f.replies.push(f.reply([notification()])); await f.controller.connect(); await tick();
        if (mode === 'duplicate') { f.replies.push(f.reply([notification()])); await tick(500); }
        expect(f.controller.getState().status).toBe('disconnected'); expect(f.messageSound.paused).toBe(true); expect(f.messageSound.src).toBe('');
        expect(f.messageSound.play).toHaveBeenCalledTimes(1); const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
});

describe('actual audio consumer actions', () => {
    test('does not register or load a source until explicitly connected; selects first track without playing', async () => {
        const f = fixture();
        expect(f.api).not.toHaveBeenCalled(); expect(f.media.bgm.src).toBe(''); expect(f.media.bgm.load).not.toHaveBeenCalled();
        await f.controller.connect();
        expect(f.media.bgm.src).toBe(BASE + 'user/audio/first.wav');
        expect(f.media.bgm.play).not.toHaveBeenCalled();
        expect(f.media.bgm.volume).toBe(0.5); expect(f.media.ambient.muted).toBe(true);
        expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual(selection);
        expect(f.controller.getTelemetry().bgm).toEqual({ src: first.url, title: first.title, playing: false, progress: 0 });
    });
    test('connects a group owner and does not replay after an uncertain receipt', async () => {
        const f = fixture(configuration(), groupSelection), original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/ack') throw new Error('lost group receipt');
            return original(path, init);
        });
        f.replies.push(f.reply([{ id: 'group-once', action: 'resume', channel: 'bgm' }]));
        await f.controller.connect();
        await tick();
        expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual(groupSelection);
        expect(f.media.bgm.play).toHaveBeenCalledTimes(1);
        expect(f.controller.getState().status).toBe('disconnected');
        const calls = f.api.mock.calls.length;
        await tick(30000);
        expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test('acknowledges only after play resolves, reports percentage, pause retains time and resume preserves selection', async () => {
        const f = fixture(); const gate = deferred();
        f.media.bgm.play.mockImplementationOnce(() => gate.promise.then(() => { f.media.bgm.paused = false; }));
        f.replies.push(f.reply([{ id: 'play', action: 'play', channel: 'bgm', track: second }]));
        await f.controller.connect(); await tick();
        expect(f.media.bgm.play).toHaveBeenCalledTimes(1); expect(f.receipts()).toEqual([]);
        gate.resolve(); await tick();
        expect(f.receipts()[0]).toMatchObject({ commandId: 'play', ok: true, current: { src: second.url, playing: true } });
        f.media.bgm.currentTime = 50;
        expect(f.controller.getTelemetry().bgm.progress).toBe(25);
        f.replies.push(f.reply([{ id: 'pause', action: 'pause', channel: 'bgm' }])); await tick(500);
        expect(f.media.bgm.paused).toBe(true); expect(f.media.bgm.currentTime).toBe(50);
        expect(f.receipts().at(-1)).toMatchObject({ commandId: 'pause', ok: true, current: { src: second.url, playing: false, progress: 25 } });
        f.replies.push(f.reply([{ id: 'resume', action: 'resume', channel: 'bgm' }])); await tick(500);
        expect(f.media.bgm.currentTime).toBe(50); expect(f.receipts().at(-1).ok).toBe(true);
        f.replies.push(f.reply([{ id: 'reset', action: 'play', channel: 'bgm', track: second }])); await tick(500);
        expect(f.media.bgm.currentTime).toBe(0);
    });
    test('load waits for finite metadata without playing and can be superseded', async () => {
        const f = fixture(); await f.controller.connect(); await tick();
        f.replies.push(f.reply([{ id: 'load', action: 'load', channel: 'bgm', track: second }])); await tick(500);
        expect(f.media.bgm.src).toBe(second.url); expect(f.receipts()).toEqual([]); expect(f.media.bgm.play).not.toHaveBeenCalled();
        f.media.bgm.emit('loadedmetadata'); await tick();
        expect(f.receipts()[0]).toMatchObject({ ok: true, current: { src: second.url, playing: false, progress: 0 } });
        f.replies.push(f.reply([{ id: 'late', action: 'load', channel: 'bgm', track: first }, { id: 'pause', action: 'pause', channel: 'bgm' }])); await tick(500);
        f.media.bgm.emit('loadedmetadata'); await tick();
        expect(f.receipts().find(item => item.commandId === 'late')).toMatchObject({ ok: false, error: 'Audio command was superseded.' });
        expect(f.media.bgm.listeners.get('loadedmetadata').size).toBe(0);
    });
    test.each(['timeout', 'nonfinite', 'error', 'disconnect'])('load rejects %s without starting playback', async kind => {
        const f = fixture(); f.replies.push(f.reply([{ id: 'load', action: 'load', channel: 'bgm', track: second }])); await f.controller.connect(); await tick();
        if (kind === 'nonfinite') { f.media.bgm.duration = Infinity; f.media.bgm.emit('loadedmetadata'); }
        if (kind === 'error') f.media.bgm.emit('error');
        if (kind === 'disconnect') f.controller.dispose();
        await tick(kind === 'timeout' ? 5000 : 0);
        if (kind === 'disconnect') expect(f.receipts()).toEqual([]); else expect(f.receipts()[0].ok).toBe(false);
        expect(f.media.bgm.play).not.toHaveBeenCalled(); expect(f.media.bgm.listeners.get('loadedmetadata').size).toBe(0);
    });
    test.each([{ action: 'load' }, { action: 'load', track: first, progress: 0 }])('rejects malformed load %#', command => {
        const f = fixture(); expect(() => audio.parseTavernHelperAudioPoll(f.reply([{ id: 'bad', channel: 'bgm', ...command }]), 'player', 1, BASE)).toThrow('invalid');
    });
    test.each([0, 50, 100])('seek %s waits for actual positioning and preserves paused or playing state', async progress => {
        for (const playing of [false, true]) {
            const f = fixture(); await f.controller.connect(); await tick();
            f.media.bgm.currentTime = 40;
            if (playing) await f.media.bgm.play();
            const plays = f.media.bgm.play.mock.calls.length;
            f.replies.push(f.reply([{ id: 'seek', action: 'seek', channel: 'bgm', progress }])); await tick(500);
            expect(f.receipts()).toEqual([]); expect(f.media.bgm.currentTime).toBe(progress * 2);
            f.media.bgm.emit('seeked'); await tick();
            expect(f.receipts()).toEqual([expect.objectContaining({ commandId: 'seek', ok: true, current: { src: first.url, title: first.title, progress, playing } })]);
            expect(f.media.bgm.play).toHaveBeenCalledTimes(plays); expect(f.media.bgm.paused).toBe(!playing);
            f.controller.dispose();
        }
    });
    test.each([NaN, Infinity, 0])('rejects unseekable duration %s without starting playback', async duration => {
        const f = fixture(); await f.controller.connect(); await tick(); f.media.bgm.duration = duration;
        f.replies.push(f.reply([{ id: 'seek', action: 'seek', channel: 'bgm', progress: 50 }])); await tick(500);
        expect(f.receipts()[0]).toMatchObject({ ok: false, error: expect.stringContaining('Audio seek failed') }); expect(f.media.bgm.play).not.toHaveBeenCalled();
    });
    test.each(['empty', 'disabled', 'throws', 'wrong position', 'timeout', 'pause', 'disconnect'])('seek handles %s without false success', async kind => {
        const config = configuration(); if (kind === 'disabled') config.bgm.enabled = false;
        const f = fixture(config); await f.controller.connect(); await tick();
        if (kind === 'empty') { f.replies.push(f.reply([{ id: 'seek', action: 'seek', channel: 'ambient', progress: 50 }])); }
        else f.replies.push(f.reply([{ id: 'seek', action: 'seek', channel: 'bgm', progress: 50 }]));
        if (kind === 'throws') Object.defineProperty(f.media.bgm, 'currentTime', { configurable: true, get: () => 0, set: () => { throw Error('private URL'); } });
        await tick(500);
        if (kind === 'wrong position') { f.media.bgm.currentTime = 20; f.media.bgm.emit('seeked'); }
        if (kind === 'pause') { f.replies.push(f.reply([{ id: 'pause', action: 'pause', channel: 'bgm' }])); await tick(500); f.media.bgm.emit('seeked'); }
        if (kind === 'disconnect') { f.controller.dispose(); f.media.bgm.emit('seeked'); }
        await tick(kind === 'timeout' ? 5000 : 0);
        if (kind === 'disconnect') expect(f.receipts()).toEqual([]);
        else expect(f.receipts().find(receipt => receipt.commandId === 'seek')).toMatchObject({ ok: false });
        expect(f.media.bgm.play).not.toHaveBeenCalled(); expect(f.media.bgm.listeners.get('seeked')?.size ?? 0).toBe(0);
    });
    test('already positioned seek succeeds without waiting for an event', async () => {
        const f = fixture(); f.replies.push(f.reply([{ id: 'zero', action: 'seek', channel: 'bgm', progress: 0 }])); await f.controller.connect(); await tick();
        expect(f.receipts()[0]).toMatchObject({ ok: true, current: { playing: false, progress: 0 } });
    });
    test('rejects actual play failure using a fixed safe diagnostic, never error URLs', async () => {
        const f = fixture(); f.media.bgm.play.mockRejectedValueOnce(new Error('https://user:private@audio.example/private?token=hidden'));
        f.replies.push(f.reply([{ id: 'resume', action: 'resume', channel: 'bgm' }]));
        await f.controller.connect(); await tick();
        expect(f.receipts()).toHaveLength(1);
        expect(f.receipts()[0]).toMatchObject({ ok: false, current: { playing: false }, error: 'Audio playback failed. Check browser playback permission and the audio file.' });
        expect(JSON.stringify(f.receipts())).not.toContain('private');
    });
    test('a pending earlier play cannot undo a later pause from the next heartbeat', async () => {
        const f = fixture(), gate = deferred();
        f.media.bgm.play.mockImplementationOnce(() => gate.promise.then(() => { f.media.bgm.paused = false; }));
        f.replies.push(f.reply([{ id: 'early', action: 'resume', channel: 'bgm' }]));
        await f.controller.connect(); await tick();
        f.replies.push(f.reply([{ id: 'later', action: 'pause', channel: 'bgm' }])); await tick(500);
        expect(f.media.bgm.paused).toBe(true);
        gate.resolve(); await tick();
        expect(f.media.bgm.paused).toBe(true);
        expect(f.receipts().find(item => item.commandId === 'early')).toMatchObject({ ok: false, error: 'Audio command was superseded.' });
        expect(f.receipts().find(item => item.commandId === 'later')).toMatchObject({ ok: true, current: { playing: false } });
    });
    test('starts a later track immediately and does not let earlier completion stop or reselect it', async () => {
        const f = fixture(), gate = deferred();
        f.media.bgm.play.mockImplementationOnce(() => gate.promise.then(() => { f.media.bgm.paused = false; }));
        f.replies.push(f.reply([{ id: 'early', action: 'play', channel: 'bgm', track: first }, { id: 'later', action: 'play', channel: 'bgm', track: second }]));
        await f.controller.connect(); await tick();
        expect(f.media.bgm.src).toBe(second.url); expect(f.media.bgm.play).toHaveBeenCalledTimes(2);
        gate.resolve(); await tick();
        expect(f.media.bgm.src).toBe(second.url); expect(f.media.bgm.paused).toBe(false);
        expect(f.receipts()).toEqual([expect.objectContaining({ commandId: 'early', ok: false }), expect.objectContaining({ commandId: 'later', ok: true })]);
    });
    test('sends current configuration version only after applying live enabled, volume and mute values', async () => {
        const f = fixture(); await f.controller.connect(); await tick();
        await f.media.bgm.play();
        const changed = configuration(); changed.bgm.enabled = false; changed.bgm.volume = 17; changed.bgm.muted = true;
        f.changeVersion(2); f.replies.push(f.reply([], { configuration: changed })); await tick(500);
        expect(f.polls().at(-1).configurationVersion).toBe(1);
        expect(f.media.bgm.volume).toBe(0.17); expect(f.media.bgm.muted).toBe(true); expect(f.media.bgm.paused).toBe(true); expect(f.media.bgm.controls).toBe(false);
        await f.media.bgm.play(); expect(f.media.bgm.paused).toBe(true);
        await tick(500); expect(f.polls().at(-1).configurationVersion).toBe(2);
        changed.enabled = false; changed.bgm.enabled = true;
        f.changeVersion(3); f.replies.push(f.reply([], { configuration: changed })); await tick(500);
        expect(f.media.ambient.controls).toBe(false);
    });
    test('retains a removed current source with empty title and handles an empty playlist safely', async () => {
        const f = fixture(); await f.controller.connect(); await tick();
        const changed = configuration(); changed.bgmPlaylist = []; f.changeVersion(2);
        f.replies.push(f.reply([], { configuration: changed })); await tick(500);
        expect(f.controller.getTelemetry().bgm).toMatchObject({ src: first.url, title: '' });
        f.media.bgm.finish(); await tick(); expect(f.media.bgm.play).not.toHaveBeenCalled();
        f.media.bgm.duration = Infinity; expect(f.controller.getTelemetry().bgm.progress).toBe(0);
    });
    test('resume on an empty unselected channel is a failed receipt, not pretend playback', async () => {
        const f = fixture(); f.replies.push(f.reply([{ id: 'empty', action: 'resume', channel: 'ambient' }]));
        await f.controller.connect(); await tick();
        expect(f.media.ambient.play).not.toHaveBeenCalled(); expect(f.receipts()[0]).toMatchObject({ ok: false, current: { src: '', playing: false, progress: 0 } });
    });
    test.each([['repeat_one', first.url, 1], ['repeat_all', second.url, 1], ['shuffle', second.url, 1], ['play_one_and_stop', first.url, 0]])('ended applies live %s mode', async (mode, expected, calls) => {
        const f = fixture(); await f.controller.connect(); await tick();
        const changed = configuration(); changed.bgm.mode = mode; f.changeVersion(2);
        f.replies.push(f.reply([], { configuration: changed })); await tick(500);
        f.media.bgm.finish(); await tick();
        expect(f.controller.getTelemetry().bgm.src).toBe(expected); expect(f.media.bgm.play).toHaveBeenCalledTimes(calls);
        expect(f.controller.getTelemetry().bgm.progress).toBe(0);
    });
    test('repeat-all wraps after the final track and repeat-one retains a removed source', async () => {
        const f = fixture(); f.replies.push(f.reply([{ id: 'last', channel: 'bgm', action: 'play', track: second }]));
        await f.controller.connect(); await tick(); f.media.bgm.finish(); await tick();
        expect(f.controller.getTelemetry().bgm.src).toBe(first.url);
        const changed = configuration(); changed.bgm.mode = 'repeat_one'; changed.bgmPlaylist = [second]; f.changeVersion(2);
        f.replies.push(f.reply([], { configuration: changed })); await tick(500); f.media.bgm.finish(); await tick();
        expect(f.controller.getTelemetry().bgm).toMatchObject({ src: first.url, title: '', playing: true });
    });
});

describe('lease, uncertainty and terminal cleanup', () => {
    test('a hung play is negatively acknowledged, and late resolution cannot resume it', async () => {
        const f = fixture(), gate = deferred();
        f.media.bgm.play.mockImplementationOnce(() => gate.promise.then(() => { f.media.bgm.paused = false; }));
        f.replies.push(f.reply([{ id: 'hung', action: 'resume', channel: 'bgm' }]));
        await f.controller.connect(); await tick();
        expect(f.receipts()).toEqual([]);
        await tick(5000);
        expect(f.receipts()).toEqual([expect.objectContaining({ commandId: 'hung', ok: false, current: expect.objectContaining({ playing: false }) })]);
        expect(f.controller.getState().error).toContain('Audio playback failed');
        gate.resolve(); await tick(); expect(f.media.bgm.paused).toBe(true);
    });
    test('a malformed registration never applies its configuration or begins polling', async () => {
        const f = fixture(); f.api.mockResolvedValueOnce({ ...f.registration(), configurationVersion: undefined });
        await f.controller.connect(); await tick(10000);
        expect(f.api).toHaveBeenCalledTimes(1); expect(f.media.bgm.src).toBe('');
        expect(f.media.bgm.play).not.toHaveBeenCalled(); expect(f.controller.getState().status).toBe('disconnected');
    });
    test.each(['poll', 'ack'])('an uncertain %s stops and clears both channels without replay or retry', async kind => {
        const f = fixture(), original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => { if (path === ROOT + '/' + kind) throw new Error('lost response'); return original(path, init); });
        f.replies.push(f.reply([{ id: 'once', action: 'resume', channel: 'bgm' }]));
        await f.controller.connect(); await tick();
        expect(f.controller.getState().status).toBe('disconnected');
        for (const media of Object.values(f.media)) { expect(media.src).toBe(''); expect(media.paused).toBe(true); }
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
        expect(f.api.mock.calls.filter(([path]) => path === ROOT + '/' + kind)).toHaveLength(1);
        expect(f.media.bgm.play.mock.calls.length).toBe(kind === 'ack' ? 1 : 0);
    });
    test('malformed ack confirmation fails closed without another command dispatch', async () => {
        const f = fixture(), original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => path === ROOT + '/ack' ? { acknowledged: false } : original(path, init));
        f.replies.push(f.reply([{ id: 'once', action: 'resume', channel: 'bgm' }])); await f.controller.connect(); await tick();
        expect(f.controller.getState().status).toBe('disconnected'); expect(f.media.bgm.src).toBe('');
    });
    test('malformed or lost registration never silently registers again or loads audio', async () => {
        const f = fixture(); f.api.mockRejectedValueOnce(new Error('lost registration'));
        await f.controller.connect(); await tick(30000);
        expect(f.api).toHaveBeenCalledTimes(1); expect(f.media.bgm.src).toBe(''); expect(f.controller.getState().error).toContain('not confirmed');
        await expect(f.controller.connect()).rejects.toThrow('new audio connection');
    });
    test('configuration parse failure leaves no stale audio playing or version acknowledgement', async () => {
        const f = fixture(); await f.controller.connect(); await tick(); await f.media.bgm.play();
        f.replies.push(f.reply([], { configurationVersion: 2, configuration: { ...configuration(), bgmPlaylist: [{ title: 'unsafe', url: 'data:audio/wav,secret' }] } }));
        await tick(500);
        expect(f.media.bgm.src).toBe(''); expect(f.controller.getState().status).toBe('disconnected');
        expect(f.polls().every(item => item.configurationVersion === 1)).toBe(true);
    });
    test('duplicate delivered commands disconnect instead of playing again', async () => {
        const f = fixture(), command = { id: 'once', action: 'resume', channel: 'bgm' };
        f.replies.push(f.reply([command])); await f.controller.connect(); await tick();
        f.replies.push(f.reply([command])); await tick(500);
        expect(f.media.bgm.play).toHaveBeenCalledTimes(1); expect(f.controller.getState().status).toBe('disconnected');
    });
    test('a stalled poll cannot outlive the local lease, and a late result cannot restart it', async () => {
        const f = fixture(), gate = deferred(); f.replies.push(() => gate.promise);
        await f.controller.connect(); await tick(); await f.media.bgm.play();
        await tick(10000); expect(f.media.bgm.src).toBe(''); expect(f.controller.getState().error).toContain('lease expired');
        gate.resolve(f.reply([{ id: 'late', action: 'resume', channel: 'bgm' }])); await tick();
        expect(f.media.bgm.play).toHaveBeenCalledTimes(1); expect(f.receipts()).toEqual([]);
    });
    test('dispose aborts requests, removes handlers and clears even a later pending play resolution', async () => {
        const f = fixture(), gate = deferred();
        f.media.bgm.play.mockImplementationOnce(() => gate.promise.then(() => { f.media.bgm.paused = false; }));
        f.replies.push(f.reply([{ id: 'pending', action: 'resume', channel: 'bgm' }])); await f.controller.connect(); await tick();
        f.controller.dispose(); f.controller.dispose();
        expect(f.api.mock.calls.find(([path]) => path === ROOT + '/poll')[1].signal.aborted).toBe(true);
        gate.resolve(); await tick();
        expect(f.media.bgm.paused).toBe(true); expect(f.media.bgm.src).toBe(''); expect(f.receipts()).toEqual([]);
        for (const media of Object.values(f.media)) expect([...media.listeners.values()].every(list => list.size === 0)).toBe(true);
        const count = f.api.mock.calls.length; f.media.bgm.finish(); await tick(30000); expect(f.api).toHaveBeenCalledTimes(count);
        expect(f.api.mock.calls.filter(([path, init]) => path === ROOT && init.method === 'DELETE')).toHaveLength(1);
    });
    test('failed close is not retried and replacement is sent only after explicit consent', async () => {
        const f = fixture(), original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => { if (init.method === 'DELETE') throw new Error('lost close'); return original(path, init); });
        await f.controller.connect({ replaceDisconnected: true });
        expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual({ ...selection, replaceDisconnected: true });
        await f.controller.disconnect(); await tick(30000);
        expect(f.controller.getState().error).toContain('not confirmed');
        expect(f.api.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1);
    });
});
