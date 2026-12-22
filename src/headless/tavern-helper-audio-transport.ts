import crypto from 'node:crypto';
import { ApiError, requireSafeId } from './contract.js';
import { readNativeAudioPlaylist } from './tavern-helper-audio.js';
import type { HeadlessSession } from './session.js';
import { packagedMessageSound } from './message-sound.js';

export type AudioChannel = 'bgm' | 'ambient';
export type AudioMode = 'repeat_one' | 'repeat_all' | 'shuffle' | 'play_one_and_stop';
export type AudioSettings = { enabled: boolean; mode: AudioMode; muted: boolean; volume: number };
export type AudioTrack = { title: string; url: string };
export type AudioConfiguration = {
    enabled: boolean;
    bgm: AudioSettings;
    ambient: AudioSettings;
    bgmPlaylist: AudioTrack[];
    ambientPlaylist: AudioTrack[];
};
export type AudioCurrent = { src: string; title: string; playing: boolean; progress: number };
export type AudioTelemetry = { bgm: AudioCurrent; ambient: AudioCurrent };
export type AudioSelection = { characterId: string; groupId?: never; chatId: string } | { groupId: string; characterId?: never; chatId: string };
export type AudioChannelCommandInput = { action: 'play' | 'load' | 'pause' | 'resume' | 'seek'; channel: AudioChannel; track?: AudioTrack; progress?: number };
export type AudioCommand = ({ id: string } & AudioChannelCommandInput) | { id: string; action: 'message-sound'; sound: string };
type AudioCommandInput = AudioChannelCommandInput | { action: 'message-sound'; sound: string };
export type AudioRegistration = {
    playerId: string;
    selection: AudioSelection;
    expiresAt: number;
    pollIntervalMs: 500;
    configurationVersion: number;
    configuration: AudioConfiguration;
};
export type AudioPlayerStatus = { connected: boolean; selection?: AudioSelection; expiresAt?: number };
export type AudioPollResult = {
    playerId: string;
    expiresAt: number;
    commands: AudioCommand[];
    configurationVersion: number;
    configuration?: AudioConfiguration;
};
export type AudioAckResult = { acknowledged: true };
export type AudioClosedResult = { closed: true };

const LEASE_MS = 10_000;
const COMMAND_TIMEOUT_MS = 8_000;
const MAX_PENDING = 16;
const MAX_RECEIPTS = 64;
const MAX_ACCOUNTS = 256;
const MAX_TRACKS_PER_CHANNEL = 256;
const MAX_CONFIG_BYTES = 1_048_576;
const MAX_TELEMETRY_BYTES = 32_768;
const CHANNELS: readonly AudioChannel[] = ['bgm', 'ambient'];
const MODES: readonly AudioMode[] = ['repeat_one', 'repeat_all', 'shuffle', 'play_one_and_stop'];

type DataObject = Record<string, unknown>;
type Receipt = { commandId: string; fingerprint: string; assertActive: () => void };
type TelemetryItem = { current: AudioCurrent; receivedAt: number };
type PendingCommand = {
    command: AudioCommand;
    assertActive: () => void;
    delivered: boolean;
    timer: NodeJS.Timeout;
    resolve: () => void;
    reject: (error: ApiError) => void;
};
type Player = {
    key: string;
    playerId: string;
    selection: AudioSelection;
    expiresAt: number;
    connected: boolean;
    configuration: AudioConfiguration;
    configurationVersion: number;
    telemetry: Partial<Record<AudioChannel, TelemetryItem>>;
    sourceCurrent: Record<AudioChannel, AudioCurrent>;
    latestCommand: Partial<Record<AudioChannel, string>>;
    pending: PendingCommand[];
    receipts: Receipt[];
};

const players = new Map<string, Player>();

function validation(message: string): never {
    throw new ApiError(400, 'validation', message);
}
function conflict(message: string): never {
    throw new ApiError(409, 'conflict', message);
}
function isObject(value: unknown): value is object {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Copy only own data properties; direct callers cannot smuggle in getter side effects. */
function objectFields(value: unknown, allowed: readonly string[], label: string, required: readonly string[] = []): DataObject {
    if (!isObject(value)) validation(`${label} must be a JSON object.`);
    let descriptors: PropertyDescriptorMap;
    let prototype: object | null;
    let keys: (string | symbol)[];
    try {
        prototype = Object.getPrototypeOf(value);
        descriptors = Object.getOwnPropertyDescriptors(value);
        keys = Reflect.ownKeys(descriptors);
    } catch {
        validation(`${label} must be a plain JSON object.`);
    }
    if (prototype !== Object.prototype && prototype !== null) validation(`${label} must be a plain JSON object.`);
    const result: DataObject = Object.create(null);
    for (const key of keys) {
        if (typeof key !== 'string' || !allowed.includes(key)) validation(`${label} contains an unknown field.`);
        const descriptor = descriptors[key];
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) validation(`${label} cannot contain accessors.`);
        result[key] = descriptor.value;
    }
    for (const key of required) if (!Object.hasOwn(result, key)) validation(`${label}.${key} is required.`);
    return result;
}

function arrayValues(value: unknown, max: number, label: string): unknown[] {
    if (!Array.isArray(value)) validation(`${label} must be an array.`);
    let descriptors: Record<string, PropertyDescriptor>;
    let keys: (string | symbol)[];
    try {
        descriptors = Object.getOwnPropertyDescriptors(value);
        keys = Reflect.ownKeys(descriptors);
    } catch {
        validation(`${label} must be a plain JSON array.`);
    }
    const lengthDescriptor = descriptors.length;
    const length = lengthDescriptor?.value;
    if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, 'value') || !Number.isSafeInteger(length) || length < 0 || length > max) validation(`${label} exceeds its item limit.`);
    if (keys.length !== length + 1 || keys.some(key => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length))) validation(`${label} must be a dense JSON array.`);
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) validation(`${label} cannot contain accessors or holes.`);
        result.push(descriptor.value);
    }
    return result;
}

function safeUrl(value: unknown, allowEmpty = false): string {
    if (typeof value !== 'string' || value.length > 8192 || (!allowEmpty && value.length === 0) || value.trim() !== value || /[\u0000-\u001f\u007f\\]/u.test(value)) validation('Audio URL is invalid or unsafe.');
    if (allowEmpty && value === '') return value;
    if (/^[a-z][a-z\d+.-]*:/iu.test(value) && !/^https?:\/\//iu.test(value)) validation('Audio URL must use HTTP(S) or a relative URL.');
    let parsed: URL;
    try {
        parsed = new URL(value, 'https://native-audio.invalid/');
    } catch {
        validation('Audio URL is invalid or unsafe.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed['pass\u0077ord']) validation('Audio URL is invalid or unsafe.');
    return value;
}

function checkedTrack(value: unknown, label: string): AudioTrack {
    const track = objectFields(value, ['title', 'url'], label, ['title', 'url']);
    if (typeof track.title !== 'string' || track.title.length > 4096) validation(`${label}.title must be text up to 4096 characters.`);
    return { title: track.title, url: safeUrl(track.url) };
}

function checkedPlaylist(value: unknown, label: string): AudioTrack[] {
    return arrayValues(value, MAX_TRACKS_PER_CHANNEL, label).map((track, index) => checkedTrack(track, `${label}[${index}]`));
}

function checkedSettings(value: unknown, label: string): AudioSettings {
    const settings = objectFields(value, ['enabled', 'mode', 'muted', 'volume'], label, ['enabled', 'mode', 'muted', 'volume']);
    if (typeof settings.enabled !== 'boolean' || typeof settings.muted !== 'boolean') validation(`${label} flags must be booleans.`);
    if (typeof settings.mode !== 'string' || !MODES.includes(settings.mode as AudioMode)) validation(`${label}.mode is invalid.`);
    if (typeof settings.volume !== 'number' || !Number.isFinite(settings.volume) || settings.volume < 0 || settings.volume > 100) validation(`${label}.volume must be between 0 and 100.`);
    return { enabled: settings.enabled, mode: settings.mode as AudioMode, muted: settings.muted, volume: settings.volume };
}

function checkedConfiguration(value: unknown): AudioConfiguration {
    const config = objectFields(value, ['enabled', 'bgm', 'ambient', 'bgmPlaylist', 'ambientPlaylist'], 'configuration', ['enabled', 'bgm', 'ambient', 'bgmPlaylist', 'ambientPlaylist']);
    if (typeof config.enabled !== 'boolean') validation('configuration.enabled must be a boolean.');
    const result: AudioConfiguration = {
        enabled: config.enabled,
        bgm: checkedSettings(config.bgm, 'configuration.bgm'),
        ambient: checkedSettings(config.ambient, 'configuration.ambient'),
        bgmPlaylist: checkedPlaylist(config.bgmPlaylist, 'configuration.bgmPlaylist'),
        ambientPlaylist: checkedPlaylist(config.ambientPlaylist, 'configuration.ambientPlaylist'),
    };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_CONFIG_BYTES) validation('Audio configuration exceeds its size limit.');
    return result;
}

function checkedCurrent(value: unknown, label: string): AudioCurrent {
    const current = objectFields(value, ['src', 'title', 'playing', 'progress'], label, ['src', 'title', 'playing', 'progress']);
    if (typeof current.title !== 'string' || current.title.length > 4096 || typeof current.playing !== 'boolean' || typeof current.progress !== 'number' || !Number.isFinite(current.progress) || current.progress < 0 || current.progress > 100) validation(`${label} is invalid.`);
    return { src: safeUrl(current.src, true), title: current.title, playing: current.playing, progress: current.progress };
}

function checkedTelemetry(value: unknown): AudioTelemetry {
    const telemetry = objectFields(value, ['bgm', 'ambient'], 'telemetry', ['bgm', 'ambient']);
    const result = { bgm: checkedCurrent(telemetry.bgm, 'telemetry.bgm'), ambient: checkedCurrent(telemetry.ambient, 'telemetry.ambient') };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_TELEMETRY_BYTES) validation('Audio telemetry exceeds its size limit.');
    return result;
}

function checkedSelection(value: unknown): AudioSelection {
    const selection = objectFields(value, ['characterId', 'groupId', 'chatId'], 'selection', ['chatId']);
    const hasCharacter = Object.hasOwn(selection, 'characterId');
    const hasGroup = Object.hasOwn(selection, 'groupId');
    if (hasCharacter === hasGroup) validation('selection must include exactly one target identifier.');
    const chatId = requireSafeId(selection.chatId, 'chatId');
    return hasGroup
        ? { groupId: requireSafeId(selection.groupId, 'groupId'), chatId }
        : { characterId: requireSafeId(selection.characterId, 'characterId'), chatId };
}

function sameSelection(left: AudioSelection, right: AudioSelection): boolean {
    if (left.chatId !== right.chatId) return false;
    const leftGroup = Object.hasOwn(left, 'groupId');
    const rightGroup = Object.hasOwn(right, 'groupId');
    if (leftGroup !== rightGroup) return false;
    return leftGroup ? left.groupId === (right as Extract<AudioSelection, { groupId: string }>).groupId : left.characterId === (right as Extract<AudioSelection, { characterId: string }>).characterId;
}

function selectionTarget(selection: AudioSelection): { id: string; kind: 'character' | 'group' } {
    return Object.hasOwn(selection, 'groupId')
        ? { id: (selection as Extract<AudioSelection, { groupId: string }>).groupId, kind: 'group' }
        : { id: (selection as Extract<AudioSelection, { characterId: string }>).characterId, kind: 'character' };
}

function sessionKey(session: HeadlessSession): string {
    if (!session || typeof session !== 'object' || typeof session.handle !== 'string' || !session.handle || session.handle.length > 256 || typeof session.directories?.root !== 'string' || !session.directories.root || session.directories.root.length > 4096) validation('A valid session account is required.');
    return JSON.stringify([session.handle, session.directories.root]);
}

function checkedId(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length < 1 || value.length > 128 || !/^[a-zA-Z0-9_-]+$/u.test(value)) validation(`${label} is invalid.`);
    return value;
}

function unknownOutcome(): ApiError {
    return new ApiError(409, 'unknown', 'The delivered audio command outcome is unknown. Reconnect explicitly; it will not be replayed.', { retryable: false });
}
function commandConflict(message = 'The audio command was not dispatched.'): ApiError {
    return new ApiError(409, 'conflict', message);
}
function invokeGuard(assertActive: () => void): boolean {
    try {
        assertActive();
        return true;
    } catch {
        return false;
    }
}

function accountPlayer(key: string): Player | undefined {
    const player = players.get(key);
    if (!player) return undefined;
    expireIfNeeded(player, Date.now());
    return player;
}

function removePending(player: Player, pending: PendingCommand): void {
    const index = player.pending.indexOf(pending);
    if (index >= 0) player.pending.splice(index, 1);
    clearTimeout(pending.timer);
}

function rejectPending(player: Player, pending: PendingCommand, error: ApiError): void {
    removePending(player, pending);
    pending.reject(error);
}

function expireIfNeeded(player: Player, now: number): void {
    if (!player.connected || now < player.expiresAt) return;
    player.connected = false;
    for (const pending of [...player.pending]) rejectPending(player, pending, pending.delivered ? unknownOutcome() : commandConflict('The audio player lease expired before command dispatch.'));
}

function rejectAll(player: Player): void {
    for (const pending of [...player.pending]) rejectPending(player, pending, pending.delivered ? unknownOutcome() : commandConflict('The audio player disconnected before command dispatch.'));
}


function publicConfiguration(value: AudioConfiguration): AudioConfiguration {
    return structuredClone(value);
}

function makeRoom(): void {
    if (players.size < MAX_ACCOUNTS) return;
    for (const [key, player] of players) {
        expireIfNeeded(player, Date.now());
        if (!player.connected && player.pending.length === 0) {
            players.delete(key);
            return;
        }
    }
    conflict('The native audio player capacity is full.');
}

export function registerNativeAudioPlayer(session: HeadlessSession, input: unknown, configuration: AudioConfiguration): AudioRegistration {
    const body = objectFields(input, ['characterId', 'groupId', 'chatId', 'replaceDisconnected'], 'registration', ['chatId']);
    if (body.replaceDisconnected !== undefined && typeof body.replaceDisconnected !== 'boolean') validation('replaceDisconnected must be a boolean.');
    const selectionInput: DataObject = Object.create(null);
    for (const field of ['characterId', 'groupId', 'chatId']) if (Object.hasOwn(body, field)) selectionInput[field] = body[field];
    const selection = checkedSelection(selectionInput);
    const normalizedConfiguration = checkedConfiguration(configuration);
    // This read binds the selection to a chat owned by this session before any broker state changes.
    const target = selectionTarget(selection);
    readNativeAudioPlaylist(session, target.id, selection.chatId, target.kind);
    const key = sessionKey(session);
    const previous = players.get(key);
    const now = Date.now();
    const previousLive = !!previous?.connected && previous.expiresAt > now;
    if (previousLive) conflict('An audio player is already connected for this account.');
    if (previous && body.replaceDisconnected !== true) conflict('Confirm replacement of the disconnected audio player explicitly.');
    if (!previous) makeRoom();
    if (previous) {
        expireIfNeeded(previous, now);
        rejectAll(previous);
    }
    const player: Player = {
        key,
        playerId: crypto.randomUUID(),
        selection,
        expiresAt: now + LEASE_MS,
        connected: true,
        configuration: normalizedConfiguration,
        configurationVersion: 1,
        telemetry: {},
        sourceCurrent: {
            bgm: { src: normalizedConfiguration.bgmPlaylist[0]?.url ?? '', title: '', playing: false, progress: 0 },
            ambient: { src: normalizedConfiguration.ambientPlaylist[0]?.url ?? '', title: '', playing: false, progress: 0 },
        },
        latestCommand: {},
        pending: [],
        receipts: [],
    };
    players.set(key, player);
    return {
        playerId: player.playerId,
        selection: { ...player.selection },
        expiresAt: player.expiresAt,
        pollIntervalMs: 500,
        configurationVersion: player.configurationVersion,
        configuration: publicConfiguration(player.configuration),
    };
}

export function readNativeAudioPlayerStatus(session: HeadlessSession): AudioPlayerStatus {
    const player = accountPlayer(sessionKey(session));
    if (!player) return { connected: false };
    return { connected: player.connected, selection: { ...player.selection }, expiresAt: player.expiresAt };
}

export function pollNativeAudioPlayer(session: HeadlessSession, input: unknown): AudioPollResult {
    const body = objectFields(input, ['playerId', 'telemetry', 'configurationVersion'], 'poll', ['playerId', 'telemetry', 'configurationVersion']);
    const playerId = checkedId(body.playerId, 'playerId');
    const telemetry = checkedTelemetry(body.telemetry);
    if (typeof body.configurationVersion !== 'number' || !Number.isSafeInteger(body.configurationVersion) || body.configurationVersion < 1) validation('configurationVersion must be a positive safe integer.');
    const key = sessionKey(session);
    const player = players.get(key);
    if (!player || player.playerId !== playerId) conflict('The audio player registration is missing or stale.');
    if (body.configurationVersion > player.configurationVersion) conflict('The audio configuration version is newer than the server version.');
    expireIfNeeded(player, Date.now());
    if (!player.connected) conflict('The audio player lease is disconnected; reconnect explicitly.');

    // Check lifecycle fences before modifying telemetry, lease, or command delivery state.
    const eligible = player.pending.filter(item => !item.delivered);
    const failedGuards = new Set<PendingCommand>();
    for (const item of eligible) if (!invokeGuard(item.assertActive)) failedGuards.add(item);

    const now = Date.now();
    for (const channel of CHANNELS) player.telemetry[channel] = { current: telemetry[channel], receivedAt: now };
    for (const channel of CHANNELS) if (!player.pending.some(item => item.command.action !== 'message-sound' && item.command.channel === channel)) player.sourceCurrent[channel] = { ...telemetry[channel] };
    player.expiresAt = now + LEASE_MS;
    for (const item of failedGuards) rejectPending(player, item, commandConflict('The audio command owner or selection changed before dispatch.'));
    const commands: AudioCommand[] = [];
    for (const item of player.pending) {
        if (item.delivered) continue;
        item.delivered = true;
        clearTimeout(item.timer);
        item.timer = setTimeout(() => {
            if (!player.pending.includes(item)) return;
            rejectPending(player, item, unknownOutcome());
        }, COMMAND_TIMEOUT_MS);
        item.timer.unref?.();
        commands.push(structuredClone(item.command));
    }
    const result: AudioPollResult = {
        playerId: player.playerId,
        expiresAt: player.expiresAt,
        commands,
        configurationVersion: player.configurationVersion,
    };
    if (body.configurationVersion !== player.configurationVersion) result.configuration = publicConfiguration(player.configuration);
    return result;
}

function receiptFingerprint(ok: boolean, current: AudioCurrent, hasError: boolean, error: string | undefined): string {
    return crypto.createHash('sha256').update(JSON.stringify([ok, current, hasError, error ?? null])).digest('hex');
}

function addReceipt(player: Player, receipt: Receipt): void {
    player.receipts.push(receipt);
    if (player.receipts.length > MAX_RECEIPTS) player.receipts.splice(0, player.receipts.length - MAX_RECEIPTS);
}

export function ackNativeAudioPlayer(session: HeadlessSession, input: unknown): AudioAckResult {
    const body = objectFields(input, ['playerId', 'commandId', 'ok', 'current', 'error'], 'acknowledgement', ['playerId', 'commandId', 'ok', 'current']);
    const playerId = checkedId(body.playerId, 'playerId');
    const commandId = checkedId(body.commandId, 'commandId');
    if (typeof body.ok !== 'boolean') validation('acknowledgement.ok must be a boolean.');
    const current = checkedCurrent(body.current, 'acknowledgement.current');
    if (body.error !== undefined && (typeof body.error !== 'string' || body.error.length > 512)) validation('acknowledgement.error must be bounded text.');
    const hasError = Object.hasOwn(body, 'error');
    const error = body.error as string | undefined;
    const fingerprint = receiptFingerprint(body.ok, current, hasError, error);
    const key = sessionKey(session);
    const player = players.get(key);
    if (!player || player.playerId !== playerId) conflict('The audio player registration is missing or stale.');
    const prior = player.receipts.find(receipt => receipt.commandId === commandId);
    if (prior) {
        if (!invokeGuard(prior.assertActive)) conflict('The audio command owner or selection is no longer active.');
        if (prior.fingerprint !== fingerprint) conflict('A conflicting audio command receipt was already recorded.');
        return { acknowledged: true };
    }
    expireIfNeeded(player, Date.now());
    if (!player.connected) conflict('The audio player lease is disconnected; reconnect explicitly.');
    const pending = player.pending.find(item => item.command.id === commandId);
    if (!pending || !pending.delivered) conflict('The audio command is unknown, expired, or was not dispatched.');
    if (!invokeGuard(pending.assertActive)) {
        rejectPending(player, pending, unknownOutcome());
        conflict('The audio command owner or selection changed before acknowledgement.');
    }

    if (pending.command.action !== 'message-sound') {
        const now = Date.now(), channel = pending.command.channel;
        player.telemetry[channel] = { current, receivedAt: now };
        if (player.latestCommand[channel] === commandId) player.sourceCurrent[channel] = { ...current };
    }
    addReceipt(player, { commandId, fingerprint, assertActive: pending.assertActive });
    removePending(player, pending);
    if (body.ok) pending.resolve();
    else pending.reject(commandConflict('The audio player rejected the command.'));
    return { acknowledged: true };
}

export function closeNativeAudioPlayer(session: HeadlessSession, input: unknown): AudioClosedResult {
    const body = objectFields(input, ['playerId'], 'disconnect', ['playerId']);
    const playerId = checkedId(body.playerId, 'playerId');
    const player = players.get(sessionKey(session));
    if (!player || player.playerId !== playerId) conflict('The audio player registration is missing or stale.');
    player.connected = false;
    rejectAll(player);
    return { closed: true };
}

/** Revokes only the current account's lease without touching persisted audio data. */
export function invalidateNativeAudioPlayer(session: HeadlessSession): void {
    const player = players.get(sessionKey(session));
    if (!player) return;
    player.connected = false;
    rejectAll(player);
}

export function assertNativeAudioPlayer(session: HeadlessSession, selectionInput: AudioSelection): void {
    const selection = checkedSelection(selectionInput);
    const player = accountPlayer(sessionKey(session));
    if (!player) throw new ApiError(501, 'unsupported', 'Native audio playback requires a connected audio player.');
    if (!player.connected || player.expiresAt <= Date.now() || !sameSelection(player.selection, selection)) conflict('The connected audio player does not own the active selection.');
}

function checkedCommand(value: AudioChannelCommandInput): AudioChannelCommandInput {
    const command = objectFields(value, ['action', 'channel', 'track', 'progress'], 'command', ['action', 'channel']);
    if (command.action !== 'play' && command.action !== 'load' && command.action !== 'pause' && command.action !== 'resume' && command.action !== 'seek') validation('Audio command action is invalid.');
    if (typeof command.channel !== 'string' || !CHANNELS.includes(command.channel as AudioChannel)) validation('Audio command channel is invalid.');
    if ((command.action === 'play' || command.action === 'load') !== Object.hasOwn(command, 'track')) validation('Only play and load require a track.');
    if (command.action === 'seek' ? typeof command.progress !== 'number' || !Number.isFinite(command.progress) || command.progress < 0 || command.progress > 100 : Object.hasOwn(command, 'progress')) validation('Only seek accepts a finite progress percentage from 0 to 100.');
    const result: AudioChannelCommandInput = { action: command.action as AudioChannelCommandInput['action'], channel: command.channel as AudioChannel };
    if (command.action === 'play' || command.action === 'load') result.track = checkedTrack(command.track, 'command.track');
    if (command.action === 'seek') result.progress = command.progress as number;
    return result;
}

export function dispatchNativeAudioCommand(session: HeadlessSession, selectionInput: AudioSelection, commandInput: AudioChannelCommandInput, assertActive: () => void, commit?: () => void): Promise<void> {
    const selection = checkedSelection(selectionInput);
    const command = checkedCommand(commandInput);
    return dispatchAudioCommand(session, selection, command, assertActive, commit);
}

/** Only this trusted entry can enqueue the packaged notification; callers supply no media. */
export function dispatchNativeMessageSound(session: HeadlessSession, selectionInput: AudioSelection, assertActive: () => void): Promise<void> {
    const selection = checkedSelection(selectionInput);
    if (typeof assertActive !== 'function') validation('An active lifecycle guard is required.');
    if (!invokeGuard(assertActive)) return Promise.reject(commandConflict('The audio command owner or selection is no longer active.'));
    return dispatchAudioCommand(session, selection, { action: 'message-sound', sound: packagedMessageSound() }, assertActive);
}

function dispatchAudioCommand(session: HeadlessSession, selection: AudioSelection, command: AudioCommandInput, assertActive: () => void, commit?: () => void): Promise<void> {
    if (typeof assertActive !== 'function') validation('An active lifecycle guard is required.');
    if (commit !== undefined && typeof commit !== 'function') validation('A synchronous commit callback is required.');
    const key = sessionKey(session);
    if (!invokeGuard(assertActive)) return Promise.reject(commandConflict('The audio command owner or selection is no longer active.'));
    const player = accountPlayer(key);
    if (!player) return Promise.reject(new ApiError(501, 'unsupported', 'Native audio playback requires a connected audio player.'));
    if (!player.connected || !sameSelection(player.selection, selection)) return Promise.reject(commandConflict('The connected audio player does not own the active selection.'));
    if (player.pending.length >= MAX_PENDING) return Promise.reject(commandConflict('The native audio command queue is full.'));
    if (commit) {
        try {
            commit();
        } catch (error) {
            return Promise.reject(error);
        }
    }

    const fullCommand: AudioCommand = { id: crypto.randomUUID(), ...command };
    let resolvePromise!: () => void;
    let rejectPromise!: (error: ApiError) => void;
    const promise = new Promise<void>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
    // Observe internal cleanup rejections even if a caller attaches its handler later.
    void promise.catch(() => undefined);
    const pending = {} as PendingCommand;
    const timer = setTimeout(() => {
        if (!player.pending.includes(pending)) return;
        rejectPending(player, pending, pending.delivered ? unknownOutcome() : commandConflict('The audio command expired before dispatch.'));
    }, COMMAND_TIMEOUT_MS);
    timer.unref?.();
    Object.assign(pending, { command: fullCommand, assertActive, delivered: false, timer, resolve: resolvePromise, reject: rejectPromise });
    player.pending.push(pending);
    if (command.action !== 'message-sound') {
        player.latestCommand[command.channel] = fullCommand.id;
        const current = player.sourceCurrent[command.channel];
        if (command.action === 'play' || command.action === 'load') player.sourceCurrent[command.channel] = { src: command.track!.url, title: command.track!.title, playing: command.action === 'play', progress: 0 };
        else if (command.action !== 'seek') {
            if (command.action === 'resume' && !current.src) current.src = (command.channel === 'bgm' ? player.configuration.bgmPlaylist : player.configuration.ambientPlaylist)[0]?.url ?? '';
            current.playing = command.action === 'resume';
        }
    }
    return promise;
}

export function readNativeCurrentAudio(session: HeadlessSession, selectionInput: AudioSelection, channelInput: AudioChannel): AudioCurrent {
    const selection = checkedSelection(selectionInput);
    if (typeof channelInput !== 'string' || !CHANNELS.includes(channelInput)) validation('Audio channel is invalid.');
    const player = accountPlayer(sessionKey(session));
    if (!player || !player.connected || !sameSelection(player.selection, selection)) conflict('The selected audio player is not connected.');
    const item = player.telemetry[channelInput];
    if (!item || Date.now() - item.receivedAt > 3000 || Date.now() < item.receivedAt) conflict('Fresh audio telemetry is not available.');
    return { ...item.current };
}

/** Source store state, not proof that a device accepted or played a request. */
export function readNativeSourceAudio(session: HeadlessSession, selectionInput: AudioSelection | undefined, channelInput: AudioChannel): AudioCurrent {
    if (typeof channelInput !== 'string' || !CHANNELS.includes(channelInput)) validation('Audio channel is invalid.');
    const selection = selectionInput === undefined ? undefined : checkedSelection(selectionInput);
    const player = accountPlayer(sessionKey(session));
    if (!selection || !player?.connected || !sameSelection(player.selection, selection)) return { src: '', title: '', playing: false, progress: 0 };
    return { ...player.sourceCurrent[channelInput] };
}

export function configureNativeAudioPlayer(session: HeadlessSession, input: {
    settings?: { enabled: boolean; bgm: AudioSettings; ambient: AudioSettings };
    selection?: AudioSelection;
    playlist?: { bgm: AudioTrack[]; ambient: AudioTrack[] };
}): void {
    const candidate = sessionKey(session);
    const player = players.get(candidate);
    if (!player) return;

    try {
        const patch = objectFields(input, ['settings', 'selection', 'playlist'], 'configuration patch');
        let settings: { enabled: boolean; bgm: AudioSettings; ambient: AudioSettings } | undefined;
        let selection: AudioSelection | undefined;
        let playlist: { bgm: AudioTrack[]; ambient: AudioTrack[] } | undefined;
        if (Object.hasOwn(patch, 'settings')) {
            const value = objectFields(patch.settings, ['enabled', 'bgm', 'ambient'], 'configuration patch.settings', ['enabled', 'bgm', 'ambient']);
            if (typeof value.enabled !== 'boolean') validation('configuration patch.settings.enabled must be a boolean.');
            settings = { enabled: value.enabled, bgm: checkedSettings(value.bgm, 'configuration patch.settings.bgm'), ambient: checkedSettings(value.ambient, 'configuration patch.settings.ambient') };
        }
        if (Object.hasOwn(patch, 'selection')) selection = checkedSelection(patch.selection);
        if (Object.hasOwn(patch, 'playlist')) {
            const value = objectFields(patch.playlist, ['bgm', 'ambient'], 'configuration patch.playlist', ['bgm', 'ambient']);
            playlist = { bgm: checkedPlaylist(value.bgm, 'configuration patch.playlist.bgm'), ambient: checkedPlaylist(value.ambient, 'configuration patch.playlist.ambient') };
        }
        const next = publicConfiguration(player.configuration);
        if (settings) {
            next.enabled = settings.enabled;
            next.bgm = settings.bgm;
            next.ambient = settings.ambient;
        }
        if (playlist && (!selection || sameSelection(selection, player.selection))) {
            next.bgmPlaylist = playlist.bgm;
            next.ambientPlaylist = playlist.ambient;
        }
        if (Buffer.byteLength(JSON.stringify(next), 'utf8') > MAX_CONFIG_BYTES) validation('Audio configuration exceeds its size limit.');
        if (JSON.stringify(next) === JSON.stringify(player.configuration)) return;
        if (player.configurationVersion >= Number.MAX_SAFE_INTEGER) conflict('The audio configuration version is exhausted. Reconnect the player.');
        player.configuration = next;
        player.configurationVersion++;
    } catch {
        player.connected = false;
        for (const pending of [...player.pending]) rejectPending(player, pending, pending.delivered ? unknownOutcome() : commandConflict('The audio configuration became invalid; reconnect to load the committed configuration.'));
    }
}

export function clearNativeAudioPlayers(): void {
    for (const player of players.values()) {
        player.connected = false;
        rejectAll(player);
    }
    players.clear();
}
