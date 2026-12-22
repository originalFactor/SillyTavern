type BrowserAudioSettings = { enabled: boolean; mode: string; muted: boolean; volume: number };
type BrowserAudioTrack = { title: string; url: string };
type BrowserAudioSnapshot = {
    settings: { revision: string; enabled: boolean; bgm: BrowserAudioSettings; ambient: BrowserAudioSettings };
    playlist: { revision: string; bgm: BrowserAudioTrack[]; ambient: BrowserAudioTrack[] } | null;
    current: Record<'bgm' | 'ambient', { src: string; title: string; playing: boolean; progress: number }>;
};
type BrowserAudioHost = { enabled: boolean; request(operation: string, args: object): Promise<any> };
type BrowserAudioModel = { src: string; playing: boolean; progress: number; enabled: boolean; playlist: BrowserAudioTrack[] };
type BrowserAudioWatch = (read: () => unknown, changed: (value: any, previous: any) => void, options?: { flush: string }) => () => void;

/** Source-realm audio APIs use the explicitly connected client player, never iframe-local media. */
export function installBrowserAudio(w: Pick<Window, 'addEventListener'> & { TavernHelper?: unknown; __extensionSaveAudioPlaylist?: (type: unknown, list: unknown) => Promise<unknown>; __extensionBindAudioController?: (type: unknown, model: BrowserAudioModel, watch: BrowserAudioWatch, enabled: () => boolean) => () => void }, host: BrowserAudioHost) {
    let disposed = false;
    let snapshot: BrowserAudioSnapshot | undefined;
    let settingsQueue: Promise<unknown> = Promise.resolve();
    let settingsVersion = 0;
    let observationVersion = 0;
    let observations = 0;
    let telemetryTimer: ReturnType<typeof setTimeout> | undefined;
    let telemetryUntil = 0;
    let telemetryError: unknown;
    const bindings = new Set<() => void>();
    const boundModels = new WeakMap<BrowserAudioModel, { references: number; release(): void }>();
    const assertActive = () => { if (!host.enabled || disposed) throw new Error('Browser audio access is disabled or this realm has stopped.'); };
    const channel = (value: unknown): 'bgm' | 'ambient' => {
        if (value !== 'bgm' && value !== 'ambient') throw new Error('Audio channel must be bgm or ambient.');
        return value;
    };
    const title = (url: string) => url.split('/').at(-1)?.split('.').at(0) || url;
    const decode = (value: any): BrowserAudioSnapshot => {
        if (!value || typeof value !== 'object' || !value.settings || typeof value.settings.revision !== 'string' || !value.current || !['bgm', 'ambient'].every(key => value.current[key] && typeof value.current[key].src === 'string' && typeof value.current[key].title === 'string' && typeof value.current[key].playing === 'boolean' && typeof value.current[key].progress === 'number')) throw new Error('Invalid native audio snapshot.');
        const playlist = value.playlist;
        if (playlist !== null && (!playlist || typeof playlist.revision !== 'string' || !['bgm', 'ambient'].every(key => Array.isArray(playlist[key]) && playlist[key].every((track: any) => track && typeof track.title === 'string' && typeof track.url === 'string')))) throw new Error('Invalid native audio playlist.');
        return value as BrowserAudioSnapshot;
    };
    const observe = async (operation: string, args: object) => {
        assertActive();
        const version = settingsVersion;
        observationVersion++;
        observations++;
        try {
            const value = decode(await host.request(operation, args));
            assertActive();
            // A late player/snapshot reply cannot undo an acknowledged local settings save.
            if (settingsVersion !== version && snapshot) value.settings = snapshot.settings;
            snapshot = value;
            telemetryError = undefined;
            return value;
        } finally { observations--; }
    };
    const refresh = () => observe('audio.snapshot', {});
    const current = () => { assertActive(); if (!snapshot) throw new Error('Browser audio has not initialized.'); return snapshot; };
    const scheduleTelemetry = () => {
        if (telemetryTimer !== undefined || disposed || !host.enabled || Date.now() >= telemetryUntil) return;
        telemetryTimer = setTimeout(() => { void observeTelemetry(); }, 1000);
    };
    const observeTelemetry = async () => {
        // Keep the timer occupied until the request settles: repeated synchronous
        // getters must not start overlapping observations.
        const version = observationVersion;
        try {
            if (disposed || !host.enabled || Date.now() >= telemetryUntil) return;
            if (observations) return;
            const value = decode(await host.request('audio.snapshot', {}));
            assertActive();
            if (version !== observationVersion) return;
            current().current = value.current;
            telemetryError = undefined;
        } catch (error) {
            if (!disposed && host.enabled && version === observationVersion) telemetryError = error;
        } finally {
            telemetryTimer = undefined;
            if (telemetryError === undefined) scheduleTelemetry();
        }
    };
    const saveSettings = (patch: object) => {
        const pending = settingsQueue.then(async () => {
            const state = current();
            const result = await host.request('audio.settings.save', { expectedRevision: state.settings.revision, ...patch });
            current().settings = result;
            settingsVersion++;
            return result;
        });
        // A failed or uncertain save fences later writes; only a fresh realm can resume.
        settingsQueue = pending;
        return pending;
    };
    const savePlaylist = async (type: 'bgm' | 'ambient', tracks: BrowserAudioTrack[], operation: 'replace' | 'append' = 'replace') => {
        const state = current();
        if (!state.playlist) throw new Error('Audio playlist requires an approved selected conversation.');
        const result = await host.request('audio.playlist.save', { expectedRevision: state.playlist.revision, channel: type, playlist: tracks, operation });
        assertActive(); state.playlist = result; return result;
    };
    const command = (action: 'play' | 'select' | 'pause' | 'resume', type: 'bgm' | 'ambient', track?: BrowserAudioTrack, importTracks?: BrowserAudioTrack[]) => observe('audio.command', { action, channel: type, ...(track ? { track } : {}), ...(importTracks ? { importTracks } : {}) });
    const api = {
        getAudioList(type: unknown) { const state = current(), key = channel(type); return state.playlist ? structuredClone(state.playlist[key]) : []; },
        replaceAudioList(type: unknown, list: unknown) { const key = channel(type); if (!Array.isArray(list)) throw new Error('Audio list must be an array.'); return savePlaylist(key, list.map((item: any) => ({ url: item.url, title: item.title || title(item.url) }))); },
        appendAudioList(type: unknown, list: unknown) { const key = channel(type); if (!Array.isArray(list)) throw new Error('Audio list must be an array.'); return savePlaylist(key, list.map((item: any) => ({ url: item.url, title: item.title || title(item.url) })), 'append'); },
        getAudioSettings(type: unknown) { const key = channel(type); return structuredClone(current().settings[key]); },
        setAudioSettings(type: unknown, patch: any) {
            const key = channel(type);
            current();
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Audio settings must be an object.');
            const selected: Record<string, unknown> = {};
            for (const field of ['enabled', 'mode', 'muted', 'volume']) if (patch[field] !== undefined) selected[field] = patch[field];
            return Object.keys(selected).length ? saveSettings({ [key]: selected }) : Promise.resolve();
        },
        getCurrentAudio(type: unknown) {
            const state = current(), key = channel(type);
            telemetryUntil = Date.now() + 5000;
            scheduleTelemetry();
            if (telemetryError !== undefined) throw telemetryError;
            return structuredClone(state.current[key]);
        },
        playAudio(type: unknown, audio: any) {
            assertActive();
            const key = channel(type);
            if (!audio || typeof audio.url !== 'string') throw new Error('Audio track URL is required.');
            audio.title = audio.title || title(audio.url);
            return command('play', key, { url: audio.url, title: audio.title });
        },
        pauseAudio(type: unknown) { return command('pause', channel(type)); },
        getAudioMasterSettings() { return { enabled: current().settings.enabled }; },
        setAudioMasterSettings(patch: any) { return saveSettings({ enabled: patch?.enabled }); },
        audioEnable() { return ''; },
        async audioPlay(input: any) { if (input?.type === 'bgm' || input?.type === 'ambient') await command((input.play ?? 'true') ? 'resume' : 'pause', input.type); return ''; },
        async audioMode(input: any) { const modes: Record<string, string> = { single: 'repeat_one', repeat: 'repeat_all', random: 'shuffle', stop: 'play_one_and_stop' }; if ((input?.type === 'bgm' || input?.type === 'ambient') && typeof input.mode === 'string' && Object.hasOwn(modes, input.mode)) await saveSettings({ [input.type]: { mode: modes[input.mode] } }); return ''; },
        async audioImport(input: any, urls: unknown) { if (input?.type !== 'bgm' && input?.type !== 'ambient' || typeof urls !== 'string') return ''; const key: 'bgm' | 'ambient' = input.type; const known = new Set(current().playlist?.[key].map(track => track.url) ?? []); const tracks = [...new Set(urls.split(',').map(url => url.trim()).filter(url => url && !known.has(url)))].map(url => ({ url, title: title(url) })); if (!tracks.length) return ''; if (input.play ?? 'true') await command('play', key, tracks[0], tracks); else await savePlaylist(key, tracks, 'append'); return ''; },
        async audioSelect(input: any, url: unknown) { if (typeof url !== 'string' || !url) return ''; const key = channel(input?.type.toLowerCase()); const track = current().playlist?.[key].find(item => item.url === url) ?? { url, title: title(url) }; await command('select', key, track); return ''; },
    };
    w.__extensionSaveAudioPlaylist = api.replaceAudioList;
    w.__extensionBindAudioController = (type, model, watch, enabled) => {
        const key = channel(type);
        const existing = boundModels.get(model);
        if (existing) { existing.references++; return () => { if (!--existing.references) existing.release(); }; }
        let active = true, applying = false, pending = 0;
        let queue: Promise<unknown> = Promise.resolve();
        const apply = () => {
            if (!active || disposed) return;
            const actual = snapshot?.current[key] ?? { src: model.src, playing: false, progress: 0 };
            applying = true;
            try { if (actual.src) model.src = actual.src; model.playing = actual.playing; model.progress = actual.progress; }
            finally { applying = false; }
        };
        const enqueue = (args: object) => {
            if (applying || !active || disposed) return;
            pending++;
            const operation = queue.then(async () => {
                if (!active) return;
                await observe('audio.command', { channel: key, ...args });
            });
            queue = operation.catch(error => {
                apply();
                if (active && !disposed) void Promise.reject(error);
            }).finally(() => { pending--; if (!pending) apply(); });
        };
        const stops = [
            watch(() => model.src, (src: string) => {
                if (applying || !src) return;
                const track = model.playlist.find(item => item.url === src);
                if (track) enqueue({ action: enabled() && model.enabled && model.playing ? 'play' : 'load', track: { title: track.title, url: track.url } });
            }, { flush: 'sync' }),
            watch(() => enabled() && model.enabled && model.playing, (playing: boolean) => {
                if (!applying) enqueue({ action: playing ? 'resume' : 'pause' });
            }, { flush: 'sync' }),
            watch(() => model.progress, (progress: number | string) => { if (!applying) enqueue({ action: 'seek', progress: Number(progress) }); }, { flush: 'sync' }),
        ];
        const timer = setInterval(() => {
            if (!active || disposed || !host.enabled || pending) return;
            telemetryUntil = Date.now() + 5000; scheduleTelemetry(); apply();
        }, 500);
        const stop = () => { active = false; clearInterval(timer); for (const stop of stops) stop(); bindings.delete(stop); boundModels.delete(model); };
        const binding = { references: 1, release: stop };
        boundModels.set(model, binding); bindings.add(stop);
        return () => { if (!--binding.references) stop(); };
    };
    const install = (value: unknown) => { if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(value, api); return value; };
    const previous = Object.getOwnPropertyDescriptor(w, 'TavernHelper');
    let helper = install(w.TavernHelper);
    Object.defineProperty(w, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: value => { previous?.set?.call(w, value); helper = install(previous?.get ? previous.get.call(w) : value); } });
    const dispose = () => {
        disposed = true;
        for (const stop of bindings) stop();
        clearTimeout(telemetryTimer);
        telemetryTimer = undefined;
        snapshot = undefined;
    };
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    return { initialize: refresh, dispose };
}
