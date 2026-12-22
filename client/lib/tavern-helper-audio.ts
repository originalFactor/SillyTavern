import type { ApiRequestInit } from "./api";

export type AudioChannel = "bgm" | "ambient";
export type AudioSettings = { enabled: boolean; mode: "repeat_one" | "repeat_all" | "shuffle" | "play_one_and_stop"; muted: boolean; volume: number };
export type AudioTrack = { title: string; url: string };
export type AudioConfiguration = { enabled: boolean; bgm: AudioSettings; ambient: AudioSettings; bgmPlaylist: AudioTrack[]; ambientPlaylist: AudioTrack[] };
export type AudioSelection = { characterId: string; groupId?: never; chatId: string } | { groupId: string; characterId?: never; chatId: string };
export type AudioCurrent = { src: string; title: string; playing: boolean; progress: number };
export type AudioTelemetry = { bgm: AudioCurrent; ambient: AudioCurrent };
export type AudioChannelCommand = { id: string; action: "play" | "load" | "pause" | "resume" | "seek"; channel: AudioChannel; track?: AudioTrack; progress?: number };
export type AudioCommand = AudioChannelCommand | { id: string; action: "message-sound"; sound: string };
export type AudioMediaElement = Pick<HTMLMediaElement, "src" | "currentSrc" | "currentTime" | "duration" | "seeking" | "paused" | "ended" | "volume" | "muted" | "controls" | "preload" | "play" | "pause" | "load" | "getAttribute" | "removeAttribute" | "addEventListener" | "removeEventListener">;
export type AudioPlayerState = { status: "disconnected" | "connecting" | "connected"; error: string };
export type AudioApiClient = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
export type TavernHelperAudioController = {
  connect(input?: { replaceDisconnected?: boolean }): Promise<void>;
  disconnect(): Promise<void>;
  dispose(): void;
  getTelemetry(): AudioTelemetry;
  getState(): AudioPlayerState;
};
type Registration = { playerId: string; selection: AudioSelection; expiresAt: number; pollIntervalMs: 500; configurationVersion: number; configuration: AudioConfiguration };
type Poll = { playerId: string; expiresAt: number; configurationVersion: number; commands: AudioCommand[]; configuration?: AudioConfiguration };
type Receipt = { commandId: string; ok: boolean; current: AudioCurrent; error?: string };
const CHANNELS: AudioChannel[] = ["bgm", "ambient"];
type PlaybackTarget = AudioChannel | "messageSound";
const PLAYBACK_TARGETS: PlaybackTarget[] = ["bgm", "ambient", "messageSound"];
const ROOT = "/tavern-helper/audio/player";
const INVALID = "The audio player response is invalid. Disconnect and inspect server state before reconnecting.";
const PLAY_FAILED = "Audio playback failed. Check browser playback permission and the audio file.";
const SUPERSEDED = "Audio command was superseded.";
const UNCERTAIN = "Audio connection was not confirmed. Playback stopped; explicitly reconnect after inspecting player status.";

function invalid(): never { throw new Error(INVALID); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  const result = record(value);
  if (Object.keys(result).some(key => !allowed.includes(key))) invalid();
  return result;
}
function text(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || value.length > max || (!empty && !value.length)) invalid();
  return value;
}
function identifier(value: unknown, chat = false): string {
  const id = text(value, 240);
  const pattern = chat ? /^(?:[\p{L}\p{N}\p{M}_\- .()]|(?<=Checkpoint |Branch )#)+$/u : /^[\p{L}\p{N}\p{M}_\- .()]+$/u;
  if (!id.trim() || new TextEncoder().encode(id).length > 240 || !pattern.test(id) || id.includes("..")) invalid();
  return id;
}
function bool(value: unknown): boolean { if (typeof value !== "boolean") invalid(); return value; }
function version(value: unknown): number { if (!Number.isSafeInteger(value) || (value as number) < 1) invalid(); return value as number; }
function expiry(value: unknown, now: number): number { const result = version(value); if (result <= now) invalid(); return result; }
function selection(value: unknown): AudioSelection {
  const item = fields(value, ["characterId", "groupId", "chatId"]);
  const hasCharacter = Object.hasOwn(item, "characterId"), hasGroup = Object.hasOwn(item, "groupId");
  if (hasCharacter === hasGroup) invalid();
  const chatId = identifier(item.chatId, true);
  return hasGroup ? { groupId: identifier(item.groupId), chatId } : { characterId: identifier(item.characterId), chatId };
}
function sameSelection(left: AudioSelection, right: AudioSelection): boolean {
  return left.chatId === right.chatId && (Object.hasOwn(left, "groupId")
    ? Object.hasOwn(right, "groupId") && left.groupId === right.groupId
    : Object.hasOwn(right, "characterId") && left.characterId === right.characterId);
}
function transportId(value: unknown): string {
  const id = text(value, 128);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) invalid();
  return id;
}

/** Resolve relative media paths against the captured server; never embed bearer capabilities. */
export function resolveTavernHelperAudioUrl(value: unknown, baseUrl: string): string {
  const input = text(value, 8192);
  if (input !== input.trim() || /[\u0000-\u001f\u007f\\]/.test(input)) invalid();
  let base: URL, url: URL;
  try { base = new URL(baseUrl); url = new URL(input, base); } catch { return invalid(); }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || !["http:", "https:"].includes(url.protocol) || url.username || url.password) invalid();
  return url.href;
}
function track(value: unknown, baseUrl: string): AudioTrack {
  const item = fields(value, ["title", "url"]);
  const result = { title: text(item.title, 4096, true), url: text(item.url, 8192) };
  resolveTavernHelperAudioUrl(result.url, baseUrl);
  return result;
}
function settings(value: unknown): AudioSettings {
  const item = fields(value, ["enabled", "mode", "muted", "volume"]);
  if (!["repeat_one", "repeat_all", "shuffle", "play_one_and_stop"].includes(item.mode as string) || typeof item.volume !== "number" || !Number.isFinite(item.volume) || item.volume < 0 || item.volume > 100) invalid();
  return { enabled: bool(item.enabled), mode: item.mode as AudioSettings["mode"], muted: bool(item.muted), volume: item.volume };
}
export function parseTavernHelperAudioConfiguration(value: unknown, baseUrl: string): AudioConfiguration {
  const item = fields(value, ["enabled", "bgm", "ambient", "bgmPlaylist", "ambientPlaylist"]);
  let size = 0;
  const playlist = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 256) invalid();
    return value.map(entry => { const result = track(entry, baseUrl); size += result.url.length + result.title.length; if (size > 8 * 1024 * 1024) invalid(); return result; });
  };
  return { enabled: bool(item.enabled), bgm: settings(item.bgm), ambient: settings(item.ambient), bgmPlaylist: playlist(item.bgmPlaylist), ambientPlaylist: playlist(item.ambientPlaylist) };
}
export function parseTavernHelperAudioRegistration(value: unknown, expected: AudioSelection, baseUrl: string, now = Date.now()): Registration {
  const item = fields(value, ["playerId", "selection", "expiresAt", "pollIntervalMs", "configurationVersion", "configuration"]);
  const selected = selection(item.selection);
  if (!sameSelection(selected, selection(expected)) || item.pollIntervalMs !== 500 || item.configurationVersion !== 1) invalid();
  return { playerId: transportId(item.playerId), selection: selected, expiresAt: expiry(item.expiresAt, now), pollIntervalMs: 500, configurationVersion: 1, configuration: parseTavernHelperAudioConfiguration(item.configuration, baseUrl) };
}
export function parseTavernHelperAudioPoll(value: unknown, playerId: string, previousVersion: number, baseUrl: string, now = Date.now()): Poll {
  const item = fields(value, ["playerId", "expiresAt", "configurationVersion", "configuration", "commands"]);
  const nextVersion = version(item.configurationVersion);
  if (item.playerId !== playerId || nextVersion < previousVersion || !Array.isArray(item.commands) || item.commands.length > 16 || (nextVersion !== previousVersion && item.configuration === undefined)) invalid();
  const ids = new Set<string>();
  const commands = item.commands.map((value): AudioCommand => {
    const candidate = record(value);
    if (candidate.action === "message-sound") {
      const command = fields(candidate, ["id", "action", "sound"]), id = transportId(command.id);
      if (ids.has(id) || typeof command.sound !== "string" || command.sound.length > 16384 || !/^data:audio\/mpeg;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(command.sound)) invalid();
      const encoded = command.sound.slice("data:audio/mpeg;base64,".length);
      if (!encoded || btoa(atob(encoded)) !== encoded) invalid();
      ids.add(id);
      return { id, action: "message-sound", sound: command.sound };
    }
    const command = fields(candidate, ["id", "action", "channel", "track", "progress"]);
    const id = transportId(command.id);
    if (ids.has(id) || !["play", "load", "pause", "resume", "seek"].includes(command.action as string) || !CHANNELS.includes(command.channel as AudioChannel) || (command.action === "play" || command.action === "load") !== (command.track !== undefined)) invalid();
    if (command.action === "seek" ? typeof command.progress !== "number" || !Number.isFinite(command.progress) || command.progress < 0 || command.progress > 100 : Object.hasOwn(command, "progress")) invalid();
    ids.add(id);
    return { id, action: command.action as AudioChannelCommand["action"], channel: command.channel as AudioChannel, ...(command.track !== undefined ? { track: track(command.track, baseUrl) } : {}), ...(command.action === "seek" ? { progress: command.progress as number } : {}) };
  });
  return { playerId, expiresAt: expiry(item.expiresAt, now), configurationVersion: nextVersion, commands, ...(item.configuration !== undefined ? { configuration: parseTavernHelperAudioConfiguration(item.configuration, baseUrl) } : {}) };
}
function confirmation(value: unknown, key: "acknowledged" | "closed") { if (fields(value, [key])[key] !== true) invalid(); }

export type TavernHelperAudioControllerOptions = {
  api: AudioApiClient;
  selection: AudioSelection;
  baseUrl: string;
  media: Record<AudioChannel, AudioMediaElement>;
  messageSound: AudioMediaElement;
  onState?: (state: AudioPlayerState) => void;
  random?: () => number;
  now?: () => number;
};

/** One explicit connection attempt. Disposal is terminal; create a new controller to reconnect. */
export function createTavernHelperAudioController(options: TavernHelperAudioControllerOptions): TavernHelperAudioController {
  const selected = selection(options.selection);
  resolveTavernHelperAudioUrl("/", options.baseUrl);
  const { api, media, messageSound } = options;
  const playback = { ...media, messageSound };
  const now = options.now ?? Date.now;
  let state: AudioPlayerState = { status: "disconnected", error: "" };
  let started = false, stopped = false, playerId = "", configurationVersion = 0;
  let configuration: AudioConfiguration | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined, leaseTimer: ReturnType<typeof setTimeout> | undefined;
  let closePromise: Promise<void> | undefined;
  const abort = new AbortController();
  const sources: Partial<Record<AudioChannel, AudioTrack>> = {};
  const generations = { bgm: 0, ambient: 0, messageSound: 0 };
  const wanted = { bgm: false, ambient: false, messageSound: false };
  const pending: Partial<Record<PlaybackTarget, (message: string) => void>> = {};
  const seen = new Set<string>();
  const listeners: Array<() => void> = [];
  const publish = (status: AudioPlayerState["status"], error = "") => { state = { status, error }; options.onState?.({ ...state }); };
  const allowed = (channel: AudioChannel) => !stopped && state.status === "connected" && !!configuration?.enabled && !!configuration[channel].enabled;
  const playlist = (channel: AudioChannel) => configuration?.[channel === "bgm" ? "bgmPlaylist" : "ambientPlaylist"] ?? [];
  const supersede = (channel: PlaybackTarget) => { generations[channel]++; pending[channel]?.(SUPERSEDED); delete pending[channel]; };
  const pause = (channel: PlaybackTarget) => { wanted[channel] = false; supersede(channel); playback[channel].pause(); };
  function current(channel: AudioChannel): AudioCurrent {
    const element = media[channel], source = sources[channel];
    const actual = element.getAttribute("src") ? element.currentSrc || element.src : "";
    if (!source || !actual) return { src: "", title: "", playing: false, progress: 0 };
    if (resolveTavernHelperAudioUrl(actual, options.baseUrl) !== resolveTavernHelperAudioUrl(source.url, options.baseUrl)) invalid();
    const title = playlist(channel).find(item => resolveTavernHelperAudioUrl(item.url, options.baseUrl) === resolveTavernHelperAudioUrl(actual, options.baseUrl))?.title ?? "";
    const progress = Number.isFinite(element.duration) && element.duration > 0 && Number.isFinite(element.currentTime) ? Math.max(0, Math.min(100, element.currentTime / element.duration * 100)) : 0;
    return { src: source.url, title, playing: !element.paused && !element.ended, progress };
  }
  function telemetry(): AudioTelemetry { return { bgm: current("bgm"), ambient: current("ambient") }; }
  function choose(channel: AudioChannel, item: AudioTrack, loadNow = true) {
    pause(channel);
    const url = resolveTavernHelperAudioUrl(item.url, options.baseUrl);
    sources[channel] = { ...item };
    media[channel].src = url;
    if (loadNow) media[channel].load();
    media[channel].currentTime = 0;
  }
  function clear() {
    for (const channel of PLAYBACK_TARGETS) {
      try { pause(channel); } catch { /* Continue clearing the other device channels. */ }
      if (channel !== "messageSound") delete sources[channel];
      try { playback[channel].controls = false; playback[channel].removeAttribute("src"); playback[channel].load(); } catch { /* Detached media must not prevent lease cleanup. */ }
    }
  }
  function request(path: string, body: unknown) {
    return api<unknown>(ROOT + path, { method: "POST", body: JSON.stringify(body), signal: abort.signal, timeoutMs: 6000 });
  }
  function disconnect(error = ""): Promise<void> {
    if (stopped) return closePromise ?? Promise.resolve();
    stopped = true;
    clearTimeout(pollTimer); clearTimeout(leaseTimer); abort.abort();
    clear();
    for (const remove of listeners) remove();
    publish("disconnected", error);
    // Closing is best-effort and never retries or re-authorizes playback.
    closePromise = playerId ? api<unknown>(ROOT, { method: "DELETE", body: JSON.stringify({ playerId }), timeoutMs: 2000 }).then(value => { confirmation(value, "closed"); }).catch(() => {
      publish("disconnected", error || "Audio stopped locally. Server disconnection was not confirmed; inspect player status before reconnecting.");
    }) : Promise.resolve();
    return closePromise;
  }
  function renew(expiresAt: number) {
    clearTimeout(leaseTimer);
    leaseTimer = setTimeout(() => { void disconnect("Audio player lease expired. Playback stopped; explicitly reconnect."); }, Math.min(10000, Math.max(0, expiresAt - now())));
  }
  function start(channel: PlaybackTarget): Promise<void> {
    if (channel === "messageSound" ? stopped || state.status !== "connected" : !allowed(channel) || !sources[channel]) return Promise.reject(new Error("Audio channel is disabled or its playlist is empty."));
    supersede(channel);
    wanted[channel] = true;
    const generation = generations[channel], element = playback[channel];
    let resolve!: () => void, reject!: (reason: Error) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    let settled = false;
    const finish = (message?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (pending[channel] === cancel) delete pending[channel];
      if (message) reject(new Error(message)); else resolve();
    };
    const cancel = (message: string) => finish(message);
    const timer = setTimeout(() => { if (generation === generations[channel]) { wanted[channel] = false; generations[channel]++; element.pause(); } finish(PLAY_FAILED); }, 5000);
    pending[channel] = cancel;
    let operation: Promise<void>;
    try { operation = element.play(); } catch { wanted[channel] = false; element.pause(); finish(PLAY_FAILED); return promise; }
    Promise.resolve(operation).then(() => {
      if (stopped || generation !== generations[channel]) {
        if (stopped || !wanted[channel]) { element.pause(); if (stopped) { element.removeAttribute("src"); element.load(); } }
        finish(SUPERSEDED);
      } else if (element.paused || element.ended) { wanted[channel] = false; finish(PLAY_FAILED); }
      else finish();
    }, () => {
      if (generation === generations[channel]) { wanted[channel] = false; element.pause(); }
      finish(generation === generations[channel] && !stopped ? PLAY_FAILED : SUPERSEDED);
    });
    return promise;
  }
  function load(channel: AudioChannel, track: AudioTrack): Promise<void> {
    if (!allowed(channel)) return Promise.reject(new Error("Audio channel is disabled or its playlist is empty."));
    choose(channel, track, false);
    const element = media[channel];
    return new Promise<void>((resolve, reject) => {
      const finish = (message?: string) => {
        clearTimeout(timer); element.removeEventListener("loadedmetadata", onLoaded);
        if (pending[channel] === cancel) delete pending[channel];
        if (message) reject(new Error(message)); else resolve();
      };
      const cancel = (message: string) => finish(message);
      const onLoaded = () => finish(Number.isFinite(element.duration) && element.duration > 0 ? undefined : PLAY_FAILED);
      const timer = setTimeout(() => finish(PLAY_FAILED), 5000);
      pending[channel] = cancel;
      element.addEventListener("loadedmetadata", onLoaded);
      element.preload = "metadata";
      try { element.load(); } catch { finish(PLAY_FAILED); }
    });
  }
  function seek(channel: AudioChannel, progress: number): Promise<void> {
    const element = media[channel];
    if (!allowed(channel) || !sources[channel] || !Number.isFinite(element.duration) || element.duration <= 0) return Promise.reject(new Error("Audio seek failed. A loaded finite-duration track is required."));
    supersede(channel);
    const target = element.duration * progress / 100;
    if (!element.seeking && element.currentTime === target) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const finish = (message?: string) => {
        clearTimeout(timer); element.removeEventListener("seeked", onSeeked);
        if (pending[channel] === cancel) delete pending[channel];
        if (message) reject(new Error(message)); else resolve();
      };
      const cancel = (message: string) => finish(message);
      const onSeeked = () => {
        if (!element.seeking) finish(Math.abs(element.currentTime - target) <= 0.1 ? undefined : "Audio seek failed. A loaded finite-duration track is required.");
      };
      const timer = setTimeout(() => finish("Audio seek failed. A loaded finite-duration track is required."), 5000);
      pending[channel] = cancel;
      element.addEventListener("seeked", onSeeked);
      try { element.currentTime = target; } catch { finish("Audio seek failed. A loaded finite-duration track is required."); }
    });
  }
  function apply(next: AudioConfiguration) {
    configuration = next;
    for (const channel of CHANNELS) {
      const element = media[channel];
      element.volume = next[channel].volume / 100; element.muted = next[channel].muted; element.controls = allowed(channel);
      if (!allowed(channel)) pause(channel);
      else if (!sources[channel] && playlist(channel)[0]) choose(channel, playlist(channel)[0]);
    }
  }
  async function execute(command: AudioCommand): Promise<Receipt> {
    let error: string | undefined;
    try {
      if (command.action === "message-sound") {
        pause("messageSound");
        if (messageSound.getAttribute("src") !== command.sound) { messageSound.src = command.sound; messageSound.load(); }
        messageSound.volume = 0.8; messageSound.muted = false; messageSound.currentTime = 0;
        await start("messageSound");
      } else if (command.action === "pause") pause(command.channel);
      else if (command.action === "load") await load(command.channel, command.track!);
      else if (command.action === "seek") await seek(command.channel, command.progress!);
      else {
        if (!allowed(command.channel)) throw new Error("Audio channel is disabled or its playlist is empty.");
        if (command.action === "play") choose(command.channel, command.track!);
        else if (!sources[command.channel] && playlist(command.channel)[0]) choose(command.channel, playlist(command.channel)[0]);
        await start(command.channel);
      }
    } catch (cause) { error = cause instanceof Error && [SUPERSEDED, PLAY_FAILED, "Audio channel is disabled or its playlist is empty.", "Audio seek failed. A loaded finite-duration track is required."].includes(cause.message) ? cause.message : PLAY_FAILED; }
    if (error && error !== SUPERSEDED && !stopped) publish(state.status, error);
    return { commandId: command.id, ok: !error, current: command.action === "message-sound" ? { src: "", title: "", playing: false, progress: 0 } : current(command.channel), ...(error ? { error } : {}) };
  }
  async function poll() {
    if (stopped) return;
    try {
      const result = parseTavernHelperAudioPoll(await request("/poll", { playerId, configurationVersion, telemetry: telemetry() }), playerId, configurationVersion, options.baseUrl, now());
      if (stopped) return;
      if (result.commands.some(command => seen.has(command.id)) || seen.size + result.commands.length > 4096) invalid();
      renew(result.expiresAt);
      if (result.configuration) apply(result.configuration);
      configurationVersion = result.configurationVersion;
      // Start effects in source order without blocking a later pause behind a pending play().
      const operations = result.commands.map(command => { seen.add(command.id); return execute(command); });
      // Heartbeats continue while play() is pending, so a later poll can still pause it.
      void Promise.all(operations).then(async receipts => {
        for (const receipt of receipts) {
          if (stopped) return;
          confirmation(await request("/ack", { playerId, ...receipt }), "acknowledged");
        }
      }).catch(() => { if (!stopped) void disconnect(UNCERTAIN); });
      if (!stopped) pollTimer = setTimeout(() => { void poll(); }, 500);
    } catch { if (!stopped) void disconnect(UNCERTAIN); }
  }
  async function connect(input: { replaceDisconnected?: boolean } = {}) {
    if (started || stopped) throw new Error("Create a new audio connection after disconnecting.");
    started = true; publish("connecting");
    try {
      const response = await request("", { ...selected, ...(input.replaceDisconnected === true ? { replaceDisconnected: true } : {}) });
      if (stopped) return;
      const result = parseTavernHelperAudioRegistration(response, selected, options.baseUrl, now());
      playerId = result.playerId;
      publish("connected");
      apply(result.configuration);
      configurationVersion = result.configurationVersion;
      renew(result.expiresAt);
      pollTimer = setTimeout(() => { void poll(); }, 0);
    } catch { if (!stopped) void disconnect(UNCERTAIN); }
  }
  messageSound.preload = "none";
  messageSound.controls = false;
  const onMessagePlay = () => { if (stopped || state.status !== "connected" || !wanted.messageSound) pause("messageSound"); };
  const onMessageError = () => { if (!stopped) { pause("messageSound"); publish(state.status, PLAY_FAILED); } };
  for (const [name, callback] of [["play", onMessagePlay], ["error", onMessageError]] as const) {
    messageSound.addEventListener(name, callback); listeners.push(() => messageSound.removeEventListener(name, callback));
  }
  for (const channel of CHANNELS) {
    const element = media[channel];
    element.preload = "none";
    const onPlay = () => { if (!allowed(channel)) { pause(channel); } else if (!element.paused) wanted[channel] = true; };
    const onPause = () => { if (element.paused) wanted[channel] = false; };
    const onError = () => { if (!stopped) { pause(channel); publish(state.status, PLAY_FAILED); } };
    const onEnded = () => {
      if (!allowed(channel) || !element.ended) return;
      pause(channel);
      element.currentTime = 0;
      const list = playlist(channel), mode = configuration![channel].mode;
      if (!list.length || mode === "play_one_and_stop") return;
      let index = list.findIndex(item => resolveTavernHelperAudioUrl(item.url, options.baseUrl) === resolveTavernHelperAudioUrl(sources[channel]?.url ?? "/", options.baseUrl));
      if (mode === "shuffle") { const random = (options.random ?? Math.random)(); index = Math.min(list.length - 1, Math.max(0, Math.floor((Number.isFinite(random) ? random : 0) * list.length))); }
      else if (mode === "repeat_all") index = (index + 1) % list.length;
      else index = Math.max(0, index);
      try { choose(channel, mode === "repeat_one" ? sources[channel] ?? list[0] : list[index]); void start(channel).catch(cause => { if (!stopped && cause instanceof Error && cause.message !== SUPERSEDED) publish(state.status, PLAY_FAILED); }); }
      catch { void disconnect(PLAY_FAILED); }
    };
    for (const [name, callback] of [["play", onPlay], ["pause", onPause], ["error", onError], ["ended", onEnded]] as const) {
      element.addEventListener(name, callback); listeners.push(() => element.removeEventListener(name, callback));
    }
  }
  return { connect, disconnect: () => disconnect(), dispose: () => { void disconnect(); }, getTelemetry: telemetry, getState: () => ({ ...state }) };
}

