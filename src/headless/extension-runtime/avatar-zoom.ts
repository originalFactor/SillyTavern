type AvatarGeometry = Record<string, number | string>;
type AvatarZoomHost = {
    getSettings(): { revision: string; movingUI: boolean; movingUIState: Record<string, AvatarGeometry>; zoomed_avatar_magnification: boolean };
    getCharacters(): { avatar?: string }[];
    isPersona(file: string): boolean;
    getUserAvatar(file: string): string;
    isMobile(): boolean;
    assertActive(): void;
    saveGeometry(id: string, geometry: AvatarGeometry): Promise<void>;
    diagnostic(error: unknown): void;
    eventSource?: { emit(event: string, id: string): unknown };
};
type AvatarZoomWindow = Window & typeof globalThis & {
    __extensionAvatarUrl(source: string): string;
    __extensionThumbnailUrl(type: string, file: string): string;
    jQuery?: (element: HTMLElement) => {
        one(type: string, handler: () => void): unknown;
        off(type: string, handler: () => void): unknown;
    };
};
type AvatarZoomState = {
    element: HTMLElement;
    listeners: (() => void)[];
    gestureListeners: (() => void)[];
    observer: MutationObserver | null;
    action: { type: 'drag' | 'resize'; x: number; y: number; width: number; height: number } | null;
};

// Source-derived avatar popup, moving UI and izoomify behavior. This function is
// serialized into the approved browser realm; keep every dependency inside it.
export function installBrowserAvatarZoom(w: AvatarZoomWindow, host: AvatarZoomHost) {
    const document = w.document;
    const geometryKeys = ['top', 'left', 'right', 'bottom', 'margin', 'width', 'height'] as const;
    const owned = new Map<HTMLElement, AvatarZoomState>();
    let disposed = false;
    const assertActive = () => {
        if (disposed) throw Error('Avatar zoom realm has stopped or been replaced.');
        host.assertActive();
    };
    const report = (error: unknown) => host.diagnostic(error);
    const guarded = <Args extends unknown[], Result>(callback: (...args: Args) => Result) => (...args: Args) => {
        try { assertActive(); return callback(...args); } catch (error) { report(error); }
    };
    const forChar = (element: Element) => element.getAttribute('forChar') ?? element.getAttribute('forchar');
    const boundZooms = () => Array.from(document.querySelectorAll<HTMLElement>('.zoomed_avatar')).filter(element => forChar(element) !== null);
    const pixels = (source: string): string => {
        // Local thumbnail routes must be resolved against the approved pixel catalog,
        // never requested from the headless server. Keep native inline #file= intact.
        const thumbnail = /^\/?thumbnail\?/.test(source);
        let result;
        if (thumbnail) {
            const query = new w.URLSearchParams(source.substring(source.indexOf('?') + 1));
            result = w.__extensionThumbnailUrl(query.get('type') ?? '', query.get('file') ?? '');
        } else {
            result = w.__extensionAvatarUrl(source);
        }
        assertActive();
        if (typeof result !== 'string' || !/^(?:data:|blob:|https?:)/i.test(result)) throw Error('Avatar pixels are not included in this approved browser context.');
        return result;
    };
    const listen = <K extends keyof HTMLElementEventMap>(state: AvatarZoomState, target: EventTarget, type: K, callback: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) => {
        // The registered event name determines the DOM event type.
        const handler = guarded((event: Event) => callback(event as HTMLElementEventMap[K]));
        target.addEventListener(type, handler, options);
        state.listeners.push(() => target.removeEventListener(type, handler, options));
    };
    const stopGesture = (state: AvatarZoomState) => {
        state.observer?.disconnect();
        for (const remove of state.gestureListeners.splice(0)) remove();
        state.action = null;
    };
    const release = (element: HTMLElement, remove: boolean) => {
        const state = owned.get(element);
        if (state) {
            stopGesture(state);
            for (const removeListener of state.listeners.splice(0)) removeListener();
            owned.delete(element);
        }
        if (remove) element.remove();
    };
    const removeZoom = (element: HTMLElement) => { assertActive(); release(element, true); };
    const style = document.createElement('style');
    style.textContent = `
.zoomed_avatar[data-extension-avatar-zoom] {
    --maxWidth: calc(90vh * 0.666);
    --leftGapWidth: calc((100vw - var(--sheldWidth, 50vw)) / 2);
    --leftPosition: max(0px, calc((var(--leftGapWidth) - var(--maxWidth)) / 2));
    min-width:100px; min-height:100px; max-width:var(--maxWidth); max-height:90vh !important;
    width:calc((100vw - var(--sheldWidth, 50vw)) / 2); height:auto; position:absolute;
    left:var(--leftPosition); bottom:0; padding:0; border:0; border-radius:10px;
    background-color:transparent; filter:drop-shadow(1px 1px 2px var(--black50a, #0008));
    backdrop-filter:blur(var(--SmartThemeBlurStrength, 0px)); z-index:29; overflow:hidden;
    display:flex; align-items:start; aspect-ratio:unset;
}
.zoomed_avatar[data-extension-avatar-zoom] .panelControlBar {
    position:absolute; right:5px; top:5px; z-index:2000; min-width:55px;
    display:flex; justify-content:flex-end; gap:0; opacity:0; transition:all var(--animation-duration-2x, 0ms);
}
.zoomed_avatar[data-extension-avatar-zoom]:hover .panelControlBar,
.zoomed_avatar[data-extension-avatar-zoom]:focus-within .panelControlBar { opacity:1; }
.zoomed_avatar[data-extension-avatar-zoom] .drag-grabber {
    position:unset; margin:0 5px; color:var(--SmartThemeBodyColor, inherit); z-index:2000;
    text-align:center; vertical-align:middle; opacity:.5; cursor:grab; display:none;
    filter:drop-shadow(0 0 0 black); transition:all var(--animation-duration-2x, 0ms);
    font-size:calc(var(--mainFontSize, 16px) * 1.3);
}
.zoomed_avatar[data-extension-avatar-zoom] .drag-grabber:hover { opacity:1; }
.zoomed_avatar[data-extension-avatar-zoom][data-moving-ui="true"] { resize:both; }
.zoomed_avatar[data-extension-avatar-zoom][data-moving-ui="true"] .drag-grabber { display:inline; }
.zoomed_avatar[data-extension-avatar-zoom] .dragClose { cursor:pointer; }
/* Source icon geometry without loading a legacy FontAwesome font stylesheet. */
.zoomed_avatar[data-extension-avatar-zoom] .drag-grabber,
.zoomed_avatar[data-extension-avatar-zoom] .dragClose { width:1.25em; line-height:1; }
.zoomed_avatar[data-extension-avatar-zoom] .drag-grabber::before,
.zoomed_avatar[data-extension-avatar-zoom] .dragClose::before { content:none; }
.zoomed_avatar[data-extension-avatar-zoom] .panelControlBar svg { display:block; width:1em; height:1em; pointer-events:none; }
.zoomed_avatar[data-extension-avatar-zoom] .dragClose:focus-visible { outline:2px solid currentColor; }
.zoomed_avatar[data-extension-avatar-zoom] .zoomed_avatar_container { width:100%; max-height:90vh; max-width:90dvh; }
.zoomed_avatar[data-extension-avatar-zoom] img { height:unset !important; width:100%; object-fit:contain !important; border-radius:10px; }
body.waifuMode .zoomed_avatar[data-extension-avatar-zoom] {
    max-width:90vh; left:0; right:0; margin:0 auto; top:50px; aspect-ratio:2 / 3;
    filter:drop-shadow(2px 2px 2px #51515199);
}
@media screen and (max-width:1000px) {
    body:not(.waifuMode) .zoomed_avatar[data-extension-avatar-zoom] {
        right:0; width:100%; max-height:calc(60dvh - 60px); max-width:90dvw;
        left:50%; top:50%; transform:translateX(-50%) translateY(-50%);
        align-items:center; justify-content:center; height:fit-content; z-index:30;
        filter:drop-shadow(2px 2px 2px #51515199);
    }
    .zoomed_avatar[data-extension-avatar-zoom] .panelControlBar { opacity:1; }
    body.waifuMode .zoomed_avatar[data-extension-avatar-zoom] { width:fit-content; max-height:calc(60dvh - 60px); max-width:90dvw; }
    body.waifuMode .zoomed_avatar[data-extension-avatar-zoom] .zoomed_avatar_container { height:100%; }
}
@media screen and (max-width:450px) {
    body:not(.waifuMode) .zoomed_avatar[data-extension-avatar-zoom] { max-height:50vh; max-width:90vw; }
}
@media (prefers-reduced-motion:reduce) {
    .zoomed_avatar[data-extension-avatar-zoom] .panelControlBar,
    .zoomed_avatar[data-extension-avatar-zoom] img { transition-duration:0ms !important; }
}`;
    assertActive();
    document.head.append(style);

    const magnify = (state: AvatarZoomState, container: HTMLElement, image: HTMLImageElement) => {
        const original = image.getAttribute('src') ?? '';
        const swap = pixels(image.getAttribute('data-izoomify-url') || original);
        const scale = image.getAttribute('data-izoomify-magnify') || '1.2';
        const duration = image.getAttribute('data-izoomify-duration') || '120';
        container.classList.add('izoomify-in');
        container.style.position = 'relative';
        container.style.overflow = 'hidden';
        image.style.transitionProperty = 'transform, -webkit-transform';
        image.style.transitionTimingFunction = 'ease';
        image.style.transitionDuration = `${duration}ms`;
        const reset = () => {
            assertActive();
            image.style.transform = 'scale(1)';
            image.style.transformOrigin = 'center top 0px';
            image.setAttribute('src', original);
        };
        const move = (event: MouseEvent | TouchEvent) => {
            const touch = 'touches' in event ? event.touches[0] : undefined;
            if (event.type.startsWith('touch')) event.preventDefault();
            if (event.type.startsWith('touch') && !touch) return;
            const rect = container.getBoundingClientRect();
            const x = touch ? touch.clientX - rect.left - w.scrollX : 'pageX' in event ? event.pageX - rect.left - w.scrollX : 0;
            const y = touch ? touch.clientY - rect.top - w.scrollY : 'pageY' in event ? event.pageY - rect.top - w.scrollY : 0;
            assertActive();
            image.style.transform = `scale(${scale})`;
            image.style.transformOrigin = `${x}px ${y}px 0px`;
            image.setAttribute('src', swap);
        };
        reset();
        const removers: (() => void)[] = [];
        const before = state.listeners.length;
        for (const type of ['mouseover', 'mousemove', 'touchstart', 'touchmove'] as const) listen(state, container, type, move, { passive: false });
        for (const type of ['mouseleave', 'mouseout', 'touchend', 'touchcancel'] as const) listen(state, container, type, reset);
        removers.push(...state.listeners.slice(before));
        const destroy = guarded(() => {
            for (const remove of removers) remove();
            reset();
            container.classList.remove('izoomify-in');
            container.style.position = '';
            container.style.overflow = '';
        });
        // Preserve the source plugin's public destroy event for extension callers.
        const jquery = w.jQuery;
        if (jquery) {
            jquery(container).one('izoomify.destroy', destroy);
            state.listeners.push(() => { jquery(container).off('izoomify.destroy', destroy); });
        } else {
            container.addEventListener('izoomify.destroy', destroy);
            state.listeners.push(() => container.removeEventListener('izoomify.destroy', destroy));
        }
    };
    const installMoving = (state: AvatarZoomState, header: HTMLElement, image: HTMLImageElement) => {
        const element = state.element;
        const metrics = () => {
            const rect = element.getBoundingClientRect();
            const css = w.getComputedStyle(element);
            const number = (key: 'top' | 'left' | 'width' | 'height', fallback: number) => Number.isFinite(parseFloat(css[key])) ? parseFloat(css[key]) : fallback;
            return { top: number('top', rect.top), left: number('left', rect.left), width: number('width', rect.width), height: number('height', rect.height), right: css.right || 'auto', bottom: css.bottom || 'auto' };
        };
        const set = (key: typeof geometryKeys[number], value: number | string) => {
            const next = typeof value === 'number' ? `${value}px` : value;
            if (element.style[key] !== next) { assertActive(); element.style[key] = next; }
        };
        const resize = () => {
            if (state.action?.type !== 'resize') return;
            const value = metrics();
            if (value.width < 50 || value.height < 50) return;
            const rect = image.getBoundingClientRect();
            const ratio = rect.width > 0 && rect.height > 0 ? rect.height / rect.width : image.naturalHeight / image.naturalWidth;
            if (!Number.isFinite(ratio) || ratio <= 0) return;
            let width = value.width, height = width * ratio;
            if (value.top + height >= w.innerHeight) { height = Math.max(0, w.innerHeight - value.top - 1); width = height / ratio; }
            if (value.left + width >= w.innerWidth) { width = Math.max(0, w.innerWidth - value.left - 1); height = width * ratio; }
            set('width', width); set('height', height);
            set('left', Math.max(0, value.left)); set('top', Math.max(0, value.top));
            if (state.action.width !== width || state.action.height !== height) {
                state.action.width = width; state.action.height = height;
                assertActive();
                const emitted = host.eventSource?.emit('resizeUI', element.id);
                if (emitted instanceof Promise) void emitted.then(assertActive).catch(report);
            }
        };
        state.observer = new w.MutationObserver(guarded(resize));
        const persist = async (type: 'drag' | 'resize') => {
            try {
                assertActive();
                const value = metrics();
                const geometry: Record<string, number | string> = { top: value.top, left: value.left, right: value.right, bottom: value.bottom, margin: 'unset' };
                if (type === 'resize') { geometry.width = value.width; geometry.height = value.height; }
                await host.saveGeometry(element.id, geometry);
                assertActive();
            } catch (error) { report(error); }
        };
        const begin = (event: MouseEvent) => {
            if (event.button !== undefined && event.button !== 0 || !host.getSettings().movingUI || host.isMobile()) return;
            const rect = element.getBoundingClientRect();
            const type = event.target === header ? 'drag' : event.clientX > rect.right - 16 && event.clientY > rect.bottom - 16 ? 'resize' : null;
            if (!type) return;
            stopGesture(state);
            const initial = metrics();
            state.action = { type, x: event.clientX, y: event.clientY, ...initial };
            if (type === 'drag') {
                event.preventDefault();
                set('height', initial.height); set('width', initial.width);
            }
            state.observer!.observe(element, { attributes: true, attributeFilter: ['style'] });
            const move = guarded((next: MouseEvent) => {
                if (state.action?.type !== 'drag') return;
                next.preventDefault();
                const value = metrics();
                const left = Math.min(Math.max(0, value.left + next.clientX - state.action.x), Math.max(0, w.innerWidth - value.width - 1));
                const top = Math.min(Math.max(0, value.top + next.clientY - state.action.y), Math.max(0, w.innerHeight - value.height - 1));
                state.action.x = next.clientX; state.action.y = next.clientY;
                element.setAttribute('data-dragged', 'true');
                set('left', left); set('top', top); set('margin', 'unset');
            });
            const end = guarded(() => {
                const action = state.action;
                if (!action) return;
                const type = action.type;
                resize();
                assertActive();
                if (!owned.has(element) || !element.isConnected) return;
                element.setAttribute('data-dragged', 'false');
                stopGesture(state);
                void persist(type);
            });
            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup', end);
            state.gestureListeners.push(() => document.removeEventListener('mousemove', move), () => document.removeEventListener('mouseup', end));
        };
        listen(state, element, 'mousedown', begin);
    };
    const open = (avatar: Element) => {
        const message = avatar.closest('.mes');
        const thumb = Array.from(avatar.children).find(child => child.tagName === 'IMG');
        const thumbURL = thumb?.getAttribute('src');
        if (!message || typeof thumbURL !== 'string') return;
        const target = thumbURL.substring(thumbURL.lastIndexOf('=') + 1);
        const name = target.replace('.png', '');
        const decoded = decodeURIComponent(target);
        const settings = host.getSettings();
        const validCharacter = host.getCharacters().some(character => character.avatar === decoded);
        if (!settings.movingUI) for (const other of boundZooms()) if (forChar(other) !== name) removeZoom(other);
        const existing = boundZooms().filter(element => forChar(element) === name);
        if (existing.length) { for (const element of existing) removeZoom(element); return; }
        let source = '';
        if (message.getAttribute('is_user') === 'true' || message.getAttribute('is_system') === 'true' && !validCharacter) {
            source = host.isPersona(decoded) ? pixels(host.getUserAvatar(target)) : pixels(thumbURL);
        } else if (message.getAttribute('is_user') === 'false') {
            const avatarSrc = /^(?:data:|\/?img\/)/i.test(thumbURL) ? thumbURL : '/characters/' + target;
            source = pixels(avatarSrc);
        }
        assertActive();
        const element = document.createElement('div');
        element.className = 'zoomed_avatar draggable';
        element.setAttribute('forChar', name);
        element.id = `zoomFor_${name}`;
        element.setAttribute('data-extension-avatar-zoom', '');
        element.setAttribute('data-moving-ui', String(settings.movingUI && !host.isMobile()));
        element.innerHTML = `<div class="panelControlBar flex-container">
            <div class="fa-fw fa-solid fa-grip drag-grabber" aria-label="Move avatar"><svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor"><circle cx="5" cy="3" r="1.5"/><circle cx="11" cy="3" r="1.5"/><circle cx="5" cy="8" r="1.5"/><circle cx="11" cy="8" r="1.5"/><circle cx="5" cy="13" r="1.5"/><circle cx="11" cy="13" r="1.5"/></svg></div>
            <div class="fa-fw fa-solid fa-circle-xmark dragClose" id="closeZoom" role="button" tabindex="0" aria-label="Close avatar"><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="8" r="6.5"/><path d="m5.5 5.5 5 5m0-5-5 5"/></svg></div>
        </div><div class="zoomed_avatar_container"><img class="zoomed_avatar_img" src="" data-izoomify-url="" data-izoomify-magnify="1.8" data-izoomify-duration="300" alt=""></div>`;
        const header = element.querySelector<HTMLElement>('.drag-grabber')!, close = element.querySelector<HTMLElement>('.dragClose')!;
        const image = element.querySelector('img')!;
        header.id = `${element.id}header`;
        image.setAttribute('src', source); image.setAttribute('data-izoomify-url', source);
        const state: AvatarZoomState = { element, listeners: [], gestureListeners: [], action: null, observer: null };
        owned.set(element, state);
        installMoving(state, header, image);
        listen(state, element, 'click', event => { if (event.target instanceof w.Element && event.target.closest('.dragClose')) removeZoom(element); });
        listen(state, element, 'touchend', event => { if (event.target instanceof w.Element && event.target.closest('.dragClose')) removeZoom(element); });
        listen(state, close, 'keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); removeZoom(element); }
        });
        listen(state, element, 'keydown', event => { if (event.key === 'Escape') removeZoom(element); });
        listen(state, image, 'dragstart', event => event.preventDefault());
        if (!host.isMobile() && settings.movingUI) {
            const saved = settings.movingUIState[element.id];
            if (saved) for (const key of geometryKeys) if (Object.hasOwn(saved, key)) element.style[key] = typeof saved[key] === 'number' ? `${saved[key]}px` : saved[key];
        }
        if (settings.zoomed_avatar_magnification && source) magnify(state, element.querySelector<HTMLElement>('.zoomed_avatar_container')!, image);
        assertActive();
        document.body.append(element);
        element.style.display = 'flex';
    };
    const click = guarded((event: MouseEvent) => {
        const avatar = event.target instanceof w.Element ? event.target.closest('.mes .avatar') : null;
        if (avatar) open(avatar);
    });
    document.addEventListener('click', click);
    const removalObserver = new w.MutationObserver(guarded(() => {
        for (const element of owned.keys()) if (!element.isConnected) release(element, false);
    }));
    removalObserver.observe(document.body, { childList: true, subtree: true });
    return {
        clear() {
            assertActive();
            // Persona source cleanup owns all character-bound zooms, including
            // compatibility-created ones, but not unrelated .zoomed_avatar UI.
            for (const element of boundZooms()) removeZoom(element);
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            document.removeEventListener('click', click);
            removalObserver.disconnect();
            for (const element of owned.keys()) release(element, true);
            style.remove();
        },
    };
}
