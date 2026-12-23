// Serialized into the opaque browser realm. Keep all runtime dependencies inside the installer.
export function installExtensionMedia(
    w: {
        document: Document;
        HTMLElement: typeof HTMLElement;
        MutationObserver: typeof MutationObserver;
        fetch: typeof fetch;
        AbortController: typeof AbortController;
        Blob: typeof Blob;
        URL: typeof URL;
        setTimeout(callback: () => void, interval: number): number;
        clearTimeout(timer: number): void;
        console: Pick<Console, 'warn'>;
    },
    host: {
        script: {
            ensureMessageMediaIsArray(message: unknown): void;
            getMediaDisplay(message: unknown): string;
            getMediaIndex(message: unknown): unknown;
            addCopyToCodeBlocks?(element: HTMLElement): void;
        };
        utils: { humanFileSize?(size: unknown): string; getSanitizedFilename?(name: unknown): Promise<string>; download?(content: BlobPart, fileName: string, contentType: string): void };
        downloadsEnabled?: boolean;
        popup?: {
            POPUP_TYPE: { DISPLAY: number; TEXT: number; CONFIRM: number; INPUT: number };
            POPUP_RESULT: { AFFIRMATIVE: number; CUSTOM1: number; CANCELLED: number };
            Popup: new (content: HTMLElement | string, type: number, value: string, options: object) => {
                dlg: HTMLDialogElement;
                value?: unknown;
                show(): Promise<unknown>;
                completeCancelled(): Promise<unknown>;
            };
        };
        resolveUrl(url: string): Promise<string>;
        readFile?(url: string): Promise<string>;
        unsupported(reason: string): never;
        diagnostic(error: unknown): void;
        isActive(): boolean;
        isManagedBrowserActive?(): boolean;
        liveChatEnabled?: boolean;
        filesEnabled?: boolean;
        unlinkMessageMedia?(messageId: number, mediaIndex: number, all: boolean, onContinued?: (result: { remaining: number }) => unknown | Promise<unknown>): Promise<{ remaining: number }>;
        setMediaCaption?(messageId: number, mediaIndex: number, caption: string): Promise<string>;
        fileAttachments?: { deleteMediaFromServer(url: string, silent?: boolean): Promise<boolean> };
        removeMessageFile?(messageId: number, fileIndex: number, onContinued?: (result: { remaining: number; deleted: boolean; url: string }) => unknown | Promise<unknown>): Promise<{ remaining: number; deleted: boolean; url: string }>;
        getChatElement(): HTMLElement | null;
    },
) {
    type Attachment = { type?: unknown; url?: unknown; title?: unknown };
    type FileAttachment = { name?: unknown; size?: unknown; text?: unknown; url?: unknown };
    type Message = { extra?: { media?: Attachment[]; files?: FileAttachment[]; inline_image?: boolean; title?: unknown; media_index?: unknown; media_display?: string } };
    type Playback = { currentTime: number; paused: boolean };
    type Navigation = {
        emit(message: Message, element: HTMLElement, direction: 'left' | 'right'): Promise<unknown>;
        save(message: Message, element: HTMLElement, direction: 'left' | 'right'): Promise<string>;
        display?(element: HTMLElement, display: 'list' | 'gallery'): Promise<string>;
        caption?(messageId: number, mediaIndex: number, caption: string): Promise<string>;
        removeFile?(candidate: Message, fileIndex: number, isCurrent: () => boolean, onContinued: (result: { remaining: number; deleted: boolean; url: string }) => unknown | Promise<unknown>): Promise<{ remaining: number; deleted: boolean; url: string }>;
        unlinkMedia?(mediaIndex: number, all: boolean, deleteFiles: boolean, isCurrent: () => boolean, onContinued: (candidate: Message, result: { remaining: number }) => unknown | Promise<unknown>): Promise<{ remaining: number }>;
    };
    type Block = { container: HTMLElement; media: HTMLImageElement | HTMLMediaElement; url: unknown };
    type Row = { element: HTMLElement; wasConnected: boolean; latest?: Render; visible?: Render };
    type Render = {
        row: Row;
        messageId: number;
        wrapper: HTMLElement;
        blocks: Block[];
        work: Set<() => void>;
        controls: Set<() => void>;
        expansions: Set<() => void>;
        files?: Map<HTMLElement, () => void>;
        timer?: number;
        published: boolean;
        mutation?: { pending: boolean; uncertain: boolean; buttons: Set<HTMLButtonElement> };
    };

    const document = w.document;
    const rows = new Map<HTMLElement, Row>();
    let disposed = false;

    // These source selectors also work in the isolated document without the legacy stylesheet.
    const style = document.createElement('style');
    style.textContent = `
        .mes_text.inline_media:not(:has(.edit_textarea)) { display: none; }
        .mes_media_wrapper button.right_menu_button, .mes_file_wrapper button.right_menu_button {
            font-family: inherit; font-size: inherit; font-weight: normal; font-variant: normal;
            line-height: 1.3; text-transform: none; white-space: normal; overflow-wrap: anywhere;
            width: auto; flex: 0 1 auto; padding: .35em .6em; margin: 0;
        }
        .mes_media_wrapper button.right_menu_button::before, .mes_file_wrapper button.right_menu_button::before { content: none; }
        .mes_media_wrapper [hidden], .mes_file_wrapper [hidden] { display: none; }
        .mes_img_controls, .mes_video_controls, .mes_img_swipes, .audio-player-header {
            display: flex; flex-wrap: wrap; align-items: center; gap: .5em; padding: .25em 0;
        }
        .audio-player-header > .audio-player-title { flex: 1 1 100%; }
        .mes_img, .mes_video { display: block; max-width: 100%; height: auto; }
        .mes_file_container, .audio-player-controls { display: flex; align-items: center; gap: .5em; flex-wrap: wrap; }
        .mes_file_name, .audio-player-title { overflow-wrap: anywhere; }
        .audio-player-time { white-space: nowrap; }
        .audio-player-progress { position: relative; flex: 1 1 5em; height: .6em; border-radius: .3em; background: #8885; }
        .audio-player-progress:focus-within { outline: 2px solid currentColor; }
        .audio-player-progress-bar { height: 100%; width: 0; border-radius: inherit; background: currentColor; }
        .audio-player-progress > input { position: absolute; inset: -.5em 0; width: 100%; margin: 0; opacity: 0; cursor: pointer; }
        .popup:has(.img_enlarged_container)[open] { display: flex; flex-direction: column; }
        .popup:has(.img_enlarged_container) > .popup-content { display: flex; flex-direction: column; overflow: hidden; }
        .popup:has(.img_enlarged_container) > button { align-self: center; flex-shrink: 0; }
        .img_enlarged_holder { min-height: 120px; flex: 1 1 auto; overflow: hidden; display: flex; align-items: center; justify-content: center; }
        .img_enlarged_holder:has(.zoomed) { overflow: auto; display: block; }
        .img_enlarged { display: block; object-fit: contain; max-width: 100%; max-height: calc(90dvh - 8em); width: auto; height: auto; cursor: zoom-in; }
        .img_enlarged.zoomed { object-fit: cover; max-width: none; max-height: none; width: auto; height: auto; cursor: zoom-out; }
        .img_enlarged_container { display: flex; flex-direction: column; justify-content: center; padding: 0; min-height: 0; height: 100%; width: 100%; }
        .img_enlarged_container pre code, .file_modal pre code { position: relative; display: block; overflow-x: auto; padding: 1em; }
        .img_enlarged_container pre { max-height: 25dvh; flex-shrink: 0; overflow: auto; }
        .popup:has(.img_enlarged.zoomed).large_dialogue_popup { width: 100dvw !important; height: 100dvh !important; max-height: 100dvh !important; max-width: 100dvw !important; padding: 0; }
        .popup:has(.img_enlarged.zoomed).large_dialogue_popup .popup-content { flex: 1 1 auto; margin: 0; padding: 0; }
        .popup:has(.img_enlarged.zoomed).large_dialogue_popup .img_enlarged_container pre { display: none; }
        .file_modal { width: 100%; height: 100%; overflow-y: auto; display: flex; text-align: left; font-size: 90%; line-height: 1.2; }
        .file_modal pre { width: 100%; min-width: 0; margin: 0; }
        .file_modal pre code { padding-right: 2.5em; }
        .file_modal .code-copy { position: absolute; top: 0; right: 0; width: 22px; height: 22px; margin: 4px; display: flex; align-items: center; justify-content: center; cursor: pointer; opacity: .4; }
        .file_modal .code-copy:hover, .file_modal .code-copy:focus-visible { opacity: .8; }
    `;
    document.head.append(style);

    const avActions = `
        <button type="button" class="right_menu_button fa-lg fa-solid fa-magnifying-glass mes_media_enlarge" title="Expand and zoom" aria-label="Expand and zoom" disabled hidden>Expand and zoom</button>
        <div class="right_menu_button fa-lg fa-solid fa-envelope-open-text mes_img_caption" title="Caption" aria-disabled="true" hidden></div>
        <button type="button" class="right_menu_button fa-lg fa-solid fa-download mes_media_download" title="Download media" aria-label="Download media" disabled hidden>Download media</button>
        <button type="button" class="right_menu_button fa-lg fa-solid fa-trash-can mes_media_delete" title="Delete" aria-label="Delete media" hidden disabled>Delete media</button>`;
    const audioTemplate = `
        <audio class="mes_audio" preload="auto" hidden></audio>
        <div class="audio-player-header">
            <div class="audio-player-title">Audio</div>
            <button type="button" class="right_menu_button mes_media_download fa-fw fa-solid fa-download" title="Download media" aria-label="Download media" disabled hidden>Download media</button>
            <button type="button" class="right_menu_button mes_media_delete fa-fw fa-solid fa-trash-can" title="Delete" aria-label="Delete media" hidden disabled>Delete media</button>
        </div>
        <div class="audio-player-controls">
            <button type="button" class="audio-player-play-pause right_menu_button fa-fw fa-solid fa-play" title="Play" aria-label="Play" disabled>Play</button>
            <div class="audio-player-time">
                <span class="audio-player-current-time">0:00</span>
                <span class="audio-player-time-separator">/</span>
                <span class="audio-player-total-time">0:00</span>
            </div>
            <div class="audio-player-progress">
                <div class="audio-player-progress-bar"></div>
                <input type="range" aria-label="Audio progress" min="0" max="0" value="0" step="any" disabled>
            </div>
            <div class="audio-player-volume-control">
                <button type="button" class="audio-player-volume right_menu_button fa-fw fa-solid fa-volume-high" title="Mute" aria-label="Mute">Mute</button>
            </div>
        </div>`;
    const galleryTemplate = `
        <button type="button" class="right_menu_button fa-lg fa-solid fa-chevron-left mes_img_swipe_left" title="Swipe left" aria-label="Swipe left" disabled hidden>Swipe left</button>
        <div class="mes_img_swipe_counter" aria-live="polite"></div>
        <button type="button" class="right_menu_button fa-lg fa-solid fa-chevron-right mes_img_swipe_right" title="Swipe right" aria-label="Swipe right" disabled hidden>Swipe right</button>`;
    const fileTemplate = `
        <div class="fa-lg fa-solid fa-file-alt mes_file_icon" aria-hidden="true"></div>
        <div class="mes_file_name"></div>
        <div class="mes_file_size"></div>
        <button type="button" class="right_menu_button mes_file_open fa-solid fa-magnifying-glass" title="View contents" aria-label="View contents">View contents</button>
        <button type="button" class="right_menu_button mes_file_delete fa-solid fa-trash-can" title="Remove the file" aria-label="Remove the file" hidden disabled>Remove the file</button>`;

    function fileSize(value: unknown) {
        let bytes = value as number;
        if (Math.abs(bytes) < 1024) return bytes + ' B';
        const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB'];
        let unit = -1;
        do {
            bytes /= 1024;
            ++unit;
        } while (Math.round(Math.abs(bytes) * 10) / 10 >= 1024 && unit < units.length - 1);
        return bytes.toFixed(1) + ' ' + units[unit];
    }

    function formatTime(seconds: number) {
        if (!Number.isFinite(seconds)) return '0:00';
        return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
    }

    function current(render: Render) {
        const { row, wrapper } = render;
        if (disposed || !host.isActive() || rows.get(row.element) !== row || !row.element.contains(wrapper)) return false;
        if (row.element.isConnected) row.wasConnected = true;
        return !row.wasConnected || row.element.isConnected;
    }

    function listen(cleanups: Set<() => void>, element: EventTarget, name: string, callback: EventListener) {
        element.addEventListener(name, callback);
        const remove = () => {
            element.removeEventListener(name, callback);
            cleanups.delete(remove);
        };
        cleanups.add(remove);
        return remove;
    }

    function clearTimer(render: Render) {
        if (render.timer === undefined) return;
        w.clearTimeout(render.timer);
        render.timer = undefined;
    }

    function cancelWork(render: Render) {
        clearTimer(render);
        for (const remove of render.work) remove();
    }

    function destroy(render: Render) {
        cancelWork(render);
        for (const close of render.expansions) close();
        for (const remove of render.controls) remove();
        for (const { media } of render.blocks) {
            if (!media.hasAttribute('src')) continue;
            if (media.localName !== 'img') {
                const playback = media as HTMLMediaElement;
                if (playback.paused === false) playback.pause();
                playback.removeAttribute('src');
                playback.load?.();
            } else {
                media.removeAttribute('src');
            }
        }
    }

    function forget(row: Row) {
        rows.delete(row.element);
        if (row.latest && row.latest !== row.visible) destroy(row.latest);
        if (row.visible) destroy(row.visible);
        row.latest = row.visible = undefined;
    }

    function retireDetachedFiles(render?: Render) {
        if (!render?.files) return;
        for (const [container, cleanup] of render.files) {
            if (!render.row.element.contains(container)) cleanup();
        }
    }

    const observer = new w.MutationObserver(records => {
        for (const row of rows.values()) {
            if (row.element.isConnected) row.wasConnected = true;
            else if (row.wasConnected || records.some(record => Array.from(record.removedNodes).some(node => node.contains(row.element)))) {
                forget(row);
                continue;
            }
            const wrapper = row.latest?.wrapper ?? row.visible?.wrapper;
            if (wrapper && !row.element.contains(wrapper)) forget(row);
            retireDetachedFiles(row.latest);
            if (row.visible !== row.latest) retireDetachedFiles(row.visible);
        }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    function play(media: HTMLMediaElement, isCurrent: () => boolean) {
        const report = (error: unknown) => { if (isCurrent()) host.diagnostic(error); };
        try {
            media.play()?.catch(report);
        } catch (error) {
            report(error);
        }
    }
    function bindDownload(render: Render, container: HTMLElement, media: HTMLImageElement | HTMLMediaElement, url: unknown, index: number) {
        const button = container.querySelector<HTMLButtonElement>('.mes_media_download');
        if (!button || host.downloadsEnabled !== true || typeof host.utils.download !== 'function'
            || typeof host.utils.getSanitizedFilename !== 'function' || typeof url !== 'string'
            || !/^(?:https?:\/\/|blob:|data:(?:image|audio|video)\/|\/?user\/(?:images|files)\/)/i.test(url)) return;
        button.hidden = false;
        let downloading = false;
        let controller: AbortController | undefined;
        let timer: number | undefined;
        render.controls.add(() => { controller?.abort(); if (timer !== undefined) w.clearTimeout(timer); });
        const isCurrent = () => current(render) && render.row.latest === render && render.row.visible === render && render.wrapper.contains(container);
        listen(render.controls, button, 'click', event => {
            event.stopPropagation();
            if (downloading || button.disabled || !isCurrent()) return;
            downloading = true;
            button.disabled = true;
            button.setAttribute('aria-busy', 'true');
            void (async () => {
                try {
                    const source = media.getAttribute('src');
                    let content: BlobPart;
                    let mime: string;
                    let segment: string;
                    const extensions: Record<string, string> = { 'image/bmp': 'bmp', 'image/gif': 'gif', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/tiff': 'tiff', 'image/webp': 'webp', 'audio/flac': 'flac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'video/mp4': 'mp4', 'video/webm': 'webm' };
                    if (/^(?:https?:|blob:|data:)/i.test(url)) {
                        if (source !== url) throw Error('The loaded media URL changed before download.');
                        if (/^https?:/i.test(url)) {
                            const remote = new w.URL(url);
                            segment = decodeURIComponent(remote.pathname.slice(remote.pathname.lastIndexOf('/') + 1));
                        } else segment = `media-${index + 1}`;
                        controller = new w.AbortController();
                        timer = w.setTimeout(() => controller?.abort(Error('Media download exceeded its 10-second deadline.')), 10_000);
                        const response = await w.fetch(url, { method: 'GET', credentials: 'omit', redirect: 'error', cache: 'force-cache', referrerPolicy: 'no-referrer', signal: controller.signal });
                        const reader = response.body?.getReader();
                        try {
                            if (!response.ok) throw Error(`Could not download media: HTTP ${response.status}`);
                            mime = (response.headers.get('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase();
                            if (!Object.hasOwn(extensions, mime)) throw Error('Loaded media type cannot be downloaded.');
                            const length = response.headers.get('Content-Length');
                            if (length !== null && (!/^\d+$/.test(length) || Number(length) > 8 * 1024 * 1024)) throw Error('Media downloads may not exceed 8 MiB.');
                            if (!reader) throw Error('The source media has no readable response body.');
                            const chunks: BlobPart[] = [];
                            let size = 0;
                            for (;;) {
                                const { done, value } = await reader.read();
                                controller.signal.throwIfAborted();
                                if (!isCurrent()) return;
                                if (done) break;
                                size += value.byteLength;
                                if (size > 8 * 1024 * 1024) throw Error('Media downloads may not exceed 8 MiB.');
                                // Fetch byte streams use non-shared ArrayBuffers.
                                chunks.push(value as Uint8Array<ArrayBuffer>);
                            }
                            if (!size) throw Error('Loaded media data is empty.');
                            content = new w.Blob(chunks, { type: mime });
                        } finally {
                            if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
                        }
                    } else {
                        const match = source && /^data:((?:image|audio|video)\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(source);
                        if (!match || match[2].length % 4 !== 0 || match[2].length > Math.ceil(8 * 1024 * 1024 / 3) * 4) throw Error('Loaded media cannot be downloaded as a bounded local file.');
                        mime = match[1].toLowerCase();
                        if (!Object.hasOwn(extensions, mime)) throw Error('Loaded media type cannot be downloaded.');
                        const binary = atob(match[2]);
                        if (!binary.length || binary.length > 8 * 1024 * 1024 || btoa(binary) !== match[2]) throw Error('Loaded media data is not canonical or exceeds 8 MiB.');
                        const bytes = new Uint8Array(binary.length);
                        for (let offset = 0; offset < binary.length; offset++) bytes[offset] = binary.charCodeAt(offset);
                        content = bytes;
                        segment = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
                    }
                    const sanitized = await host.utils.getSanitizedFilename!(segment);
                    controller?.signal.throwIfAborted();
                    if (!isCurrent()) return;
                    const stem = sanitized.replace(/\.[^.]*$/, '') || `media-${index + 1}`;
                    host.utils.download!(content, `${stem}.${extensions[mime]}`, mime);
                } catch (error) {
                    if (isCurrent()) host.diagnostic(error);
                } finally {
                    if (timer !== undefined) w.clearTimeout(timer);
                    controller?.abort();
                    controller = undefined;
                    timer = undefined;
                    downloading = false;
                    if (isCurrent()) { button.disabled = false; button.removeAttribute('aria-busy'); }
                }
            })();
        });
    }

    function bindAudio(render: Render, container: HTMLElement, audio: HTMLAudioElement, url: unknown) {
        const title = container.querySelector<HTMLElement>('.audio-player-title')!;
        const fileName = typeof url === 'string' && !url.startsWith('data:') ? url.slice(url.lastIndexOf('/') + 1) : '';
        title.textContent = audio.title || 'Audio';
        if (!audio.title && fileName) {
            try { title.textContent = decodeURIComponent(fileName); }
            catch { title.textContent = fileName; }
        }

        const playButton = container.querySelector<HTMLButtonElement>('.audio-player-play-pause')!;
        const muteButton = container.querySelector<HTMLButtonElement>('.audio-player-volume')!;
        const currentTime = container.querySelector('.audio-player-current-time')!.firstChild!;
        const totalTime = container.querySelector('.audio-player-total-time')!.firstChild!;
        const bar = container.querySelector<HTMLElement>('.audio-player-progress-bar')!;
        const progress = container.querySelector<HTMLInputElement>('.audio-player-progress > input')!;
        const isCurrent = () => current(render) && render.row.visible === render && render.wrapper.contains(audio);
        const canUpdate = () => current(render) && (!render.published || isCurrent());

        const updateTime = () => {
            if (!canUpdate()) return;
            const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
            currentTime.nodeValue = formatTime(audio.currentTime);
            totalTime.nodeValue = formatTime(duration);
            bar.style.width = duration > 0 ? (audio.currentTime / duration * 100) + '%' : '0%';
            progress.max = String(duration);
            progress.value = String(audio.currentTime || 0);
            progress.setAttribute('aria-valuetext', formatTime(audio.currentTime));
            progress.disabled = duration <= 0;
        };
        const updatePlay = () => {
            if (!canUpdate()) return;
            const playing = !audio.paused && !audio.ended;
            const label = playing ? 'Pause' : 'Play';
            playButton.textContent = playButton.title = label;
            playButton.setAttribute('aria-label', label);
            playButton.classList.toggle('fa-play', !playing);
            playButton.classList.toggle('fa-pause', playing);
        };
        const updateVolume = () => {
            if (!canUpdate()) return;
            const muted = audio.muted || audio.volume === 0;
            const label = audio.muted ? 'Unmute' : 'Mute';
            muteButton.textContent = muteButton.title = label;
            muteButton.setAttribute('aria-label', label);
            muteButton.classList.toggle('fa-volume-xmark', muted);
            muteButton.classList.toggle('fa-volume-low', !muted && audio.volume < 0.5);
            muteButton.classList.toggle('fa-volume-high', !muted && audio.volume >= 0.5);
        };

        for (const event of ['loadedmetadata', 'durationchange', 'timeupdate']) listen(render.controls, audio, event, updateTime);
        for (const event of ['play', 'pause', 'ended']) listen(render.controls, audio, event, updatePlay);
        listen(render.controls, audio, 'volumechange', updateVolume);
        listen(render.controls, playButton, 'click', () => {
            if (!isCurrent() || playButton.disabled) return;
            if (audio.paused) play(audio, isCurrent);
            else audio.pause();
        });
        listen(render.controls, muteButton, 'click', () => {
            if (!isCurrent()) return;
            audio.muted = !audio.muted;
            updateVolume();
        });
        listen(render.controls, progress, 'input', () => {
            if (!isCurrent() || progress.disabled) return;
            audio.currentTime = Number(progress.value);
            updateTime();
        });
    }

    function bindFile(render: Render, container: HTMLElement, attachment: FileAttachment, message: Message, index: number, navigation?: Navigation) {
        const button = container.querySelector<HTMLButtonElement>('.mes_file_open')!;
        const removeButton = container.querySelector<HTMLButtonElement>('.mes_file_delete')!;
        const cleanups = new Set<() => void>();
        const cleanup = () => {
            for (const remove of cleanups) remove();
            render.files?.delete(container);
            render.work.delete(cleanup);
        };
        (render.files ??= new Map()).set(container, cleanup);
        render.work.add(cleanup);
        let opening = false;
        const open = async () => {
            if (opening || !current(render) || render.row.latest !== render || !render.row.element.contains(container)) return;
            opening = true;
            try {
                const popupApi = host.popup;
                if (!popupApi) host.unsupported('File attachment contents (popup is not available)');
                let fileText = attachment.text;
                if (!fileText) {
                    if (!host.readFile) host.unsupported('File attachment contents (file reader is not available)');
                    if (typeof attachment.url !== 'string') throw Error('Missing file attachment URL.');
                    fileText = await host.readFile(attachment.url);
                }
                if (!current(render) || render.row.latest !== render || !render.row.element.contains(container)) return;
                const content = document.createElement('div');
                content.className = 'file_modal textarea_compact fontsize90p';
                const pre = document.createElement('pre'), code = document.createElement('code');
                code.className = 'txt';
                code.textContent = String(fileText);
                pre.append(code); content.append(pre);
                host.script.addCopyToCodeBlocks?.(content);
                const popup = new popupApi.Popup(content, popupApi.POPUP_TYPE.TEXT, '', { wide: true, large: true });
                const release = () => { cleanups.delete(close); };
                const close = () => {
                    release();
                    void popup.completeCancelled().catch(host.diagnostic);
                };
                cleanups.add(close);
                try { void popup.show().then(release, error => { release(); host.diagnostic(error); }); }
                catch (error) { release(); throw error; }
            } catch (error) {
                host.diagnostic(error);
            } finally {
                opening = false;
            }
        };
        listen(cleanups, button, 'click', event => {
            event.stopPropagation();
            void open();
        });
        const removeFile = navigation?.removeFile;
        if (removeFile && host.removeMessageFile && host.popup && host.liveChatEnabled === true) {
            bindMutation(render, removeButton, async (isCurrent, setUncertain) => {
                if (!isCurrent()) return;
                const popupApi = host.popup!;
                const content = document.createElement('div');
                content.textContent = 'Are you sure you want to delete this file?';
                const popup = new popupApi.Popup(content, popupApi.POPUP_TYPE.CONFIRM, '', {});
                const close = () => {
                    cleanups.delete(close);
                    void popup.completeCancelled().catch(host.diagnostic);
                };
                cleanups.add(close);
                let confirmation: unknown;
                try { confirmation = await popup.show(); } finally { cleanups.delete(close); }
                if (confirmation !== popupApi.POPUP_RESULT.AFFIRMATIVE || !isCurrent()) return;
                const files = message.extra?.files;
                if (!Array.isArray(files) || index < 0 || index >= files.length) throw Error('Message file no longer exists at this index.');
                const candidate: Message = { ...message, extra: { ...(message.extra ?? {}), files: files.slice() } };
                let continued = false;
                setUncertain(true);
                await removeFile(candidate, index, isCurrent, async result => {
                    if (!isCurrent()) throw Error('The message file render was replaced. Do not replay removal.');
                    if (!Array.isArray(candidate.extra?.files) || result.remaining !== candidate.extra.files.length) throw Error('Message file removal has no matching remaining-file receipt. Inspect saved state; do not replay it.');
                    setUncertain(false);
                    continued = true;
                    appendToRow(candidate, render.row.element, 'keep', navigation);
                });
                if (!continued) return;
            }, {
                cleanups,
                contains: () => render.row.element.contains(container),
                ownerCurrent: () => host.isManagedBrowserActive?.() !== false,
            });
        }
    }

    function bindMediaDeletion(render: Render, container: HTMLElement, index: number, count: number, navigation?: Navigation) {
        const button = container.querySelector<HTMLButtonElement>('.mes_media_delete')!;
        const unlinkMedia = navigation?.unlinkMedia;
        if (!unlinkMedia || host.liveChatEnabled !== true || host.filesEnabled !== true || !host.unlinkMessageMedia
            || !host.fileAttachments?.deleteMediaFromServer || !host.popup) return;

        const cleanups = new Set<() => void>();
        const cleanup = () => {
            for (const remove of cleanups) remove();
            render.work.delete(cleanup);
        };
        render.work.add(cleanup);
        bindMutation(render, button, async (isCurrent, setUncertain) => {
            if (!isCurrent()) return;
            const popupApi = host.popup!;
            const content = document.createElement('div');
            const title = document.createElement('h3');
            title.textContent = 'Delete media from message?';
            const warning = document.createElement('p');
            warning.textContent = 'This action can\'t be undone.';
            content.append(title, warning);
            const popup = new popupApi.Popup(content, popupApi.POPUP_TYPE.CONFIRM, '', {
                okButton: 'Delete one',
                cancelButton: false,
                customButtons: [
                    { text: 'Delete all', appendAtEnd: true, result: popupApi.POPUP_RESULT.CUSTOM1 },
                    { text: 'Cancel', appendAtEnd: true, result: popupApi.POPUP_RESULT.CANCELLED },
                ],
                customInputs: [{ id: 'delete_media_files_checkbox', type: 'checkbox', label: 'Also delete files from server', defaultState: true }],
            });
            const close = () => {
                cleanups.delete(close);
                void popup.completeCancelled().catch(host.diagnostic);
            };
            cleanups.add(close);
            let confirmation: unknown;
            try { confirmation = await popup.show(); }
            finally { cleanups.delete(close); }
            if ((confirmation !== popupApi.POPUP_RESULT.AFFIRMATIVE && confirmation !== popupApi.POPUP_RESULT.CUSTOM1) || !isCurrent()) return;

            const all = confirmation === popupApi.POPUP_RESULT.CUSTOM1;
            const deleteFiles = popup.dlg.querySelector<HTMLInputElement>('#delete_media_files_checkbox')?.checked === true;
            let continued = false;
            setUncertain(true);
            await unlinkMedia(index, all, deleteFiles, isCurrent, async (candidate, result) => {
                if (!isCurrent()) throw Error('The message media render was replaced. Do not replay removal.');
                const expected = all ? 0 : count - 1;
                const remaining = Array.isArray(candidate.extra?.media) ? candidate.extra.media.length : 0;
                if (!Number.isSafeInteger(result.remaining) || result.remaining !== expected || remaining !== expected) throw Error('Message media removal has no matching remaining-media receipt. Inspect saved state; do not replay it.');
                appendToRow(candidate, render.row.element, 'keep', navigation);
                setUncertain(false);
                continued = true;
            });
            if (!continued) return;
        }, {
            cleanups,
            contains: () => render.row.element.contains(container),
            ownerCurrent: () => host.isManagedBrowserActive?.() === true,
        });
    }


    function bindImageCaption(render: Render, container: HTMLElement, source: HTMLImageElement, attachment: Attachment, index: number, message: Message, navigation?: Navigation) {
        const captionButton = container.querySelector<HTMLElement>('.mes_img_caption');
        const caption = navigation?.caption;
        if (!captionButton || !caption || typeof host.setMediaCaption !== 'function') return;
        captionButton.removeAttribute('aria-disabled');
        captionButton.hidden = false;
        captionButton.setAttribute('role', 'button');
        captionButton.tabIndex = 0;
        const open = async () => {
            if (!current(render) || render.row.latest !== render || render.row.visible !== render || !render.wrapper.contains(captionButton)) return;
            if (host.popup === undefined) { host.diagnostic(Error('Media caption requires the source input popup.')); return; }
            const initial = String(attachment.title ?? source.title ?? '');
            const popupApi = host.popup;
            const popup = new popupApi.Popup('', popupApi.POPUP_TYPE.INPUT, initial, { okButton: 'Save', cancelButton: 'Cancel' });
            let confirmation: unknown;
            try { confirmation = await popup.show(); }
            catch (error) { host.diagnostic(error); return; }
            // Source Popup INPUT resolves with the submitted text (or null/false on cancel).
            const submitted = confirmation;
            if (submitted === null || submitted === undefined || submitted === false) return;
            const draft = typeof submitted === 'string' ? submitted : String(submitted);
            if (!current(render) || render.row.latest !== render || render.row.visible !== render || !render.wrapper.contains(captionButton) || host.isManagedBrowserActive?.() === false) return;
            const mutation = render.mutation ??= { pending: false, uncertain: false, buttons: new Set() };
            if (mutation.pending || mutation.uncertain) return;
            mutation.pending = true;
            const release = (uncertain: boolean) => {
                mutation.pending = false;
                if (current(render) && render.row.latest === render && render.row.visible === render) {
                    captionButton.removeAttribute('aria-busy');
                    captionButton.setAttribute('aria-disabled', String(uncertain));
                    if (uncertain) mutation.uncertain = true;
                }
            };
            captionButton.setAttribute('aria-busy', 'true');
            if (draft === initial) { release(false); return; }
            let receipt: string;
            try { receipt = await caption(render.messageId, index, draft); }
            catch (error) { if (current(render)) host.diagnostic(error); release(false); return; }
            if (receipt !== draft) { if (current(render)) host.diagnostic(Error('Media caption has no verified caption receipt. Inspect saved state; do not replay it.')); release(true); return; }
            // Apply the verified receipt to the live attachment and source media title.
            attachment.title = receipt;
            source.title = receipt;
            release(false);
            // The host may have retired the realm after a real save; only redraw while active.
            if (current(render) && render.row.latest === render && render.row.visible === render) {
                try { appendToRow(message, render.row.element, 'keep', navigation); } catch (error) { host.diagnostic(error); }
            }
        };
        listen(render.controls, captionButton, 'click', event => { event.stopPropagation(); void open().catch(host.diagnostic); });
        listen(render.controls, captionButton, 'keydown', event => {
            const key = (event as KeyboardEvent).key;
            if (key === 'Enter' || key === ' ') { event.preventDefault(); event.stopPropagation(); void open().catch(host.diagnostic); }
        });
    }

    function bindExpansion(render: Render, container: HTMLElement, source: HTMLImageElement | HTMLMediaElement) {
        if (!host.popup) return;
        const popupApi = host.popup;
        const button = container.querySelector<HTMLButtonElement>('.mes_media_enlarge')!;
        button.hidden = false;
        const expand = (event: Event) => {
            event.stopPropagation();
            if (!current(render) || render.row.visible !== render || !render.wrapper.contains(source)
                || source.classList.contains('error') || !source.hasAttribute('src')) return;
            // Reuse the loaded, authorized projection. Enlargement grants no new URL read.
            const media = document.createElement(source.localName === 'video' ? 'video' : 'img');
            media.className = 'img_enlarged';
            if (media.localName === 'img' && event.currentTarget === button) media.classList.add('zoomed');
            media.setAttribute('src', source.getAttribute('src')!);
            if (media.localName === 'video') {
                (media as HTMLVideoElement).controls = true;
                (media as HTMLVideoElement).autoplay = true;
            }
            const holder = document.createElement('div');
            holder.className = 'img_enlarged_holder';
            holder.append(media);
            const content = document.createElement('div');
            content.className = 'img_enlarged_container';
            content.append(holder);
            const controls = new Set<() => void>();
            listen(controls, media, 'click', click => {
                media.classList.toggle('zoomed', media.localName === 'img' && !media.classList.contains('zoomed'));
                click.stopPropagation();
            });
            if (source.title.trim()) {
                const pre = document.createElement('pre'), code = document.createElement('code');
                code.className = 'img_enlarged_title txt';
                code.textContent = source.title;
                pre.append(code); content.append(pre);
                listen(controls, code, 'click', click => click.stopPropagation());
                host.script.addCopyToCodeBlocks?.(content);
            }
            const popup = new popupApi.Popup(content, popupApi.POPUP_TYPE.DISPLAY, '', { large: true, transparent: true });
            popup.dlg.style.width = 'unset'; popup.dlg.style.height = 'unset';
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                render.expansions.delete(close);
                for (const remove of controls) remove();
                if (media.localName === 'video') {
                    const video = media as HTMLVideoElement;
                    if (video.paused === false) video.pause();
                    video.removeAttribute('src'); video.load?.();
                } else media.removeAttribute('src');
            };
            const close = () => {
                release();
                void popup.completeCancelled().catch(host.diagnostic);
            };
            listen(controls, popup.dlg, 'click', close);
            render.expansions.add(close);
            try { void popup.show().then(release, error => { release(); host.diagnostic(error); }); }
            catch (error) { release(); host.diagnostic(error); }
        };
        const report = (event: Event) => { try { expand(event); } catch (error) { host.diagnostic(error); } };
        listen(render.controls, button, 'click', report);
        if (source.localName === 'img') listen(render.controls, source, 'click', report);
    }

    function bindMutation(
        render: Render,
        button: HTMLButtonElement,
        activate: (isCurrent: () => boolean, setUncertain: (value: boolean) => void) => Promise<void>,
        options: { cleanups?: Set<() => void>; contains?: () => boolean; ownerCurrent?: () => boolean } = {},
    ) {
        const mutation = render.mutation ??= { pending: false, uncertain: false, buttons: new Set() };
        mutation.buttons.add(button);
        button.hidden = button.disabled = false;
        const isCurrent = () => current(render) && render.row.latest === render && render.row.visible === render
            && (options.contains?.() ?? render.wrapper.contains(button)) && options.ownerCurrent?.() !== false;
        if (options.cleanups && options.cleanups !== render.controls) options.cleanups.add(() => { mutation.buttons.delete(button); });
        listen(options.cleanups ?? render.controls, button, 'click', event => {
            event.stopPropagation();
            if (mutation.pending || mutation.uncertain || !isCurrent()) return;
            mutation.pending = true;
            for (const control of mutation.buttons) {
                control.disabled = true;
                control.setAttribute('aria-busy', 'true');
            }
            void activate(isCurrent, value => { mutation.uncertain = value; }).catch(error => { if (isCurrent()) host.diagnostic(error); }).finally(() => {
                mutation.pending = false;
                if (!isCurrent()) return;
                for (const control of mutation.buttons) {
                    control.removeAttribute('aria-busy');
                    control.disabled = mutation.uncertain;
                }
            });
        });
    }

    function bindGallery(render: Render, controls: HTMLElement, message: Message, navigation: Navigation) {
        for (const button of Array.from(controls.querySelectorAll<HTMLButtonElement>('button'))) {
            const direction = button.classList.contains('mes_img_swipe_left') ? 'left' : 'right';
            bindMutation(render, button, async (isCurrent, setUncertain) => {
                // Source suppresses navigation while a media generator is animating the row.
                if (render.row.element.querySelector('.mes_img.fa-fade, .mes_video.fa-fade')) return;
                const candidate: Message = JSON.parse(JSON.stringify(message));
                const media = candidate.extra?.media;
                if (!Array.isArray(media) || !media.length || host.script.getMediaDisplay(candidate) !== 'gallery') return;
                const index = host.script.getMediaIndex(candidate) as number;
                await navigation.emit(candidate, render.row.element, direction);
                if (!isCurrent()) return;
                // Source retains the pre-event array and index, including listener appends.
                if (media.length === 1) return;
                const next = direction === 'left' ? index === 0 ? media.length - 1 : index - 1
                    : index === media.length - 1 ? 0 : index + 1;
                const selected = direction === 'right' && next >= media.length ? 0 : next;
                candidate.extra!.media_index = selected;
                setUncertain(true);
                const receipt = await navigation.save(candidate, render.row.element, direction);
                if (!isCurrent()) return;
                if (receipt !== String(selected)) throw Error('Media navigation has no verified index receipt. Inspect saved state; do not replay it.');
                setUncertain(false);
                appendToRow(candidate, render.row.element, 'adjust', navigation);
            });
        }
    }

    function bindDisplay(render: Render, container: HTMLElement, gallery: boolean, message: Message, navigation?: Navigation) {
        const display = gallery ? 'list' : 'gallery';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `right_menu_button fa-lg fa-solid ${gallery ? 'fa-list mes_media_gallery' : 'fa-images mes_media_list'}`;
        button.textContent = button.title = gallery ? 'Show list' : 'Show gallery';
        button.setAttribute('aria-label', button.title);
        button.hidden = button.disabled = true;
        container.append(button);
        if (!navigation?.display) return;
        bindMutation(render, button, async (isCurrent, setUncertain) => {
            setUncertain(true);
            const receipt = await navigation.display!(render.row.element, display);
            if (!isCurrent()) return;
            if (receipt !== display) throw Error('Media display has no verified display receipt. Inspect saved state; do not replay it.');
            setUncertain(false);
            appendToRow({ ...message, extra: { ...message.extra, media_display: display } }, render.row.element, 'keep', navigation);
        });
    }

    function createBlock(render: Render, attachment: Attachment, index: number, title: unknown, count: number, gallery: boolean, message: Message, navigation?: Navigation): Block {
        if (!attachment.type) attachment.type = 'image';
        const type = attachment.type === 'audio' || attachment.type === 'video' ? attachment.type : 'image';
        if (type !== attachment.type) w.console.warn('Unknown media type, defaulting to image.', attachment.type);
        const container = document.createElement('div');
        container.className = 'mes_media_container';
        container.dataset.index = String(index);
        if (type === 'audio') {
            container.classList.add('mes_audio_container', 'audio-player');
            container.innerHTML = audioTemplate;
        } else if (type === 'video') {
            container.classList.add('mes_video_container');
            container.innerHTML = `<div class="mes_video_controls">${avActions}</div><video class="mes_video" controls preload="metadata"></video>`;
        } else {
            container.classList.add('mes_img_container');
            container.innerHTML = `<div class="mes_img_controls">${avActions}</div><img class="mes_img" alt="">`;
        }
        const media = container.querySelector<HTMLImageElement | HTMLMediaElement>('img, video, audio')!;
        media.title = String(attachment.title || title || '');
        if (type === 'audio') bindAudio(render, container, media as HTMLAudioElement, attachment.url);
        else {
            bindExpansion(render, container, media);
            if (type === 'image') bindImageCaption(render, container, media as HTMLImageElement, attachment, index, message, navigation);
        }

        if (gallery) {
            container.classList.add('img_swipes');
            const controls = document.createElement('div');
            controls.className = 'mes_img_swipes';
            controls.innerHTML = galleryTemplate;
            controls.querySelector('.mes_img_swipe_counter')!.textContent = (index + 1) + '/' + count;
            container.append(controls);
            if (navigation) bindGallery(render, controls, message, navigation);
        }
        bindDisplay(render, container, gallery, message, navigation);
        bindDownload(render, container, media, attachment.url, index);
        bindMediaDeletion(render, container, index, count, navigation);
        return { container, media, url: attachment.url };
    }

    async function load(render: Render, { container, media, url }: Block, done: () => void) {
        const isCurrent = () => current(render) && render.row.latest === render
            && (!render.published || render.wrapper.contains(media));
        const image = media.localName === 'img' ? media as HTMLImageElement : undefined;
        const playButton = container.querySelector<HTMLButtonElement>('.audio-player-play-pause');
        const downloadButton = container.querySelector<HTMLButtonElement>('.mes_media_download');
        let waiting = true;
        const expandButton = container.querySelector<HTMLButtonElement>('.mes_media_enlarge');
        const settle = (failed: boolean) => {
            if (!isCurrent()) return;
            media.classList.toggle('error', failed);
            if (image) {
                if (failed) image.alt = '';
                else image.removeAttribute('alt');
            }
            if (playButton) playButton.disabled = failed;
            if (downloadButton) downloadButton.disabled = failed;
            if (expandButton) expandButton.disabled = failed;
            if (waiting) {
                waiting = false;
                done();
            }
        };

        try {
            await Promise.resolve();
            if (!isCurrent()) return;
            if (typeof url !== 'string' || !url) throw Error('Missing media attachment URL.');
            const resolved = await host.resolveUrl(url);
            if (!isCurrent()) return;
            if (typeof resolved !== 'string' || !resolved) throw Error('The media URL resolver returned an empty URL.');
            listen(render.work, media, image ? 'load' : 'loadeddata', () => settle(false));
            listen(render.work, media, 'error', () => settle(true));
            if (playButton) playButton.disabled = false;
            if (expandButton) expandButton.disabled = false;
            media.setAttribute('src', resolved);
            if (image?.complete) settle(image.naturalWidth === 0);
            else if (!image && (media as HTMLMediaElement).readyState >= 2) settle(false);
        } catch (error) {
            if (!isCurrent()) return;
            host.diagnostic(error);
            settle(true);
        }
    }

    function replaceMedia(render: Render) {
        const { row, wrapper } = render;
        const states = new Map<string, Playback>();
        wrapper.querySelectorAll<HTMLMediaElement>('video, audio').forEach(media => {
            if (media.currentSrc && media.readyState > 0) states.set(media.currentSrc, { currentTime: media.currentTime, paused: media.paused });
        });
        if (row.visible) destroy(row.visible);
        wrapper.replaceChildren(...render.blocks.map(block => block.container));
        row.visible = render;

        if (!states.size) return;
        for (const { media } of render.blocks) {
            if (media.localName === 'img') continue;
            const element = media as HTMLMediaElement;
            const isCurrent = () => current(render) && row.latest === render && wrapper.contains(element);
            const restore = () => {
                if (!isCurrent()) return;
                const state = states.get(element.currentSrc);
                if (!state) return;
                try { element.currentTime = state.currentTime; }
                catch (error) { host.diagnostic(error); }
                if (!state.paused) play(element, isCurrent);
            };
            if (element.readyState >= 1) restore();
            else {
                const remove = listen(render.work, element, 'loadedmetadata', () => {
                    remove();
                    restore();
                });
            }
        }
    }

    function appendToRow(message: Message, element: HTMLElement, scrollBehavior: string, navigation?: Navigation) {
        const extra = message?.extra;
        const media = Array.isArray(extra?.media) ? extra.media : [];
        const files = Array.isArray(extra?.files) ? extra.files : [];
        const display = media.length ? host.script.getMediaDisplay(message) : null;
        const wrapper = element.querySelector<HTMLElement>('.mes_media_wrapper');
        const fileWrapper = element.querySelector<HTMLElement>('.mes_file_wrapper');
        const chat = (media.length || files.length) && scrollBehavior !== 'none' ? host.getChatElement() : null;
        const height = chat?.scrollHeight ?? 0;
        const position = chat?.scrollTop ?? 0;
        const adjustScroll = () => {
            if (chat) chat.scrollTop = scrollBehavior === 'keep' ? position : position + chat.scrollHeight - height;
        };

        const previous = rows.get(element);
        const messageId = Number(element.getAttribute('mesid'));
        if (!media.length || !wrapper) {
            if (previous) forget(previous);
        } else if (previous?.latest) {
            if (previous.latest === previous.visible) cancelWork(previous.latest);
            else destroy(previous.latest);
            previous.latest = undefined;
        }

        if (display) {
            element.setAttribute('data-media-display', display);
            wrapper?.setAttribute('data-media-display', display);
        } else {
            element.removeAttribute('data-media-display');
            wrapper?.removeAttribute('data-media-display');
        }
        element.querySelectorAll('.mes_text').forEach(text => text.classList.toggle('inline_media', media.length > 0 && extra?.inline_image === false));

        const renderWrapper = media.length && wrapper ? wrapper : files.length ? fileWrapper : null;
        let render: Render | undefined;
        if (renderWrapper) {
            const row = rows.get(element) ?? { element, wasConnected: element.isConnected };
            render = { row, messageId: Number.isSafeInteger(messageId) && messageId >= 0 ? messageId : -1, wrapper: renderWrapper, blocks: [], work: new Set(), controls: new Set(), expansions: new Set(), published: false };
            rows.set(element, row);
            row.latest = render;
        }

        if (fileWrapper) {
            fileWrapper.replaceChildren();
            for (let index = 0; index < files.length; index++) {
                const file = files[index];
                const container = document.createElement('div');
                container.className = 'mes_media_container mes_file_container';
                container.dataset.index = String(index);
                container.innerHTML = fileTemplate;
                const name = container.querySelector<HTMLElement>('.mes_file_name')!;
                const size = container.querySelector<HTMLElement>('.mes_file_size')!;
                name.textContent = String(file?.name ?? '');
                if (file?.name != null) name.title = name.textContent;
                size.textContent = fileSize(file?.size);
                if (file?.size != null) size.title = String(file.size);
                fileWrapper.append(container);
                if (render) bindFile(render, container, file ?? {}, message, index, navigation);
            }
        }

        if (!media.length || !wrapper || !render) {
            wrapper?.replaceChildren();
            if (render) {
                render.published = true;
                render.row.visible = render;
            }
            adjustScroll();
            return;
        }

        const gallery = display === 'gallery';
        const index = gallery ? Number(host.script.getMediaIndex(message)) : 0;
        const first = Number.isInteger(index) && index >= 0 && index < media.length ? index : 0;
        const end = gallery ? first + 1 : media.length;
        const row = render.row;

        for (let i = first; i < end; i++) {
            const attachment = media[i];
            render.blocks.push(createBlock(render, attachment && typeof attachment === 'object' ? attachment : {}, i, extra?.title, media.length, gallery, message, navigation));
        }

        // Publish at most once. Media and native URL reads can finish after the visual deadline.
        const publish = () => {
            clearTimer(render);
            if (render.published || !current(render) || row.latest !== render) return;
            render.published = true;
            replaceMedia(render);
            adjustScroll();
        };
        let waiting = render.blocks.length;
        render.timer = w.setTimeout(publish, 200);
        for (const block of render.blocks) {
            void load(render, block, () => {
                if (--waiting === 0) void Promise.resolve().then(publish);
            });
        }
    }

    function appendMediaToMessage(input: unknown, target: unknown, scrollBehavior = 'adjust', navigation?: Navigation) {
        if (disposed || !host.isActive()) return;
        host.script.ensureMessageMediaIsArray(input);
        // The upstream entry point receives a jQuery selection. Internal callers may have the row itself.
        const message = input as Message;
        if (target instanceof w.HTMLElement) appendToRow(message, target, scrollBehavior, navigation);
        else if (target && typeof target === 'object' && 'length' in target && typeof target.length === 'number') {
            const selection = target as ArrayLike<unknown>;
            for (let index = 0; index < selection.length; index++) {
                const element = selection[index];
                if (element instanceof w.HTMLElement) appendToRow(message, element, scrollBehavior, navigation);
            }
        }
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        observer.disconnect();
        for (const row of rows.values()) forget(row);
        style.remove();
    }

    return { appendMediaToMessage, dispose };
}
