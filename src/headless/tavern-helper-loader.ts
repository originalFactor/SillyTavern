import { ApiError } from './contract.js';
import { createNativeDisplayApi } from './tavern-helper-display.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

const ToastMode = Object.freeze({ NONE: 'none', STATIC: 'static', STOPPABLE: 'stoppable' } as const);
type Callback = () => unknown;
type Options = {
    slug?: string | null; blocking?: boolean; toastMode?: string; message?: string; title?: string; stopTooltip?: string;
    onHide?: Callback | null; onStop?: Callback | null; overlayContent?: unknown; predisposed?: boolean;
};
let sequence = 0;

/** Handles, including the legacy singleton, belong to one live native script, never to a display client. */
export function createNativeLoader(host: NativeHelperHost) {
    const display = createNativeDisplayApi(host);
    const handles = new Map<string, Handle>();
    let legacy: Handle | undefined;
    const active = () => {
        host.assertActive();
        return Array.from(handles.values()).filter(handle => handle.isActive);
    };
    const report = () => host.diagnostic('Native loader callback failed.');
    class Handle {
        static get EMPTY() { return new Handle({ predisposed: true }); }
        readonly #id!: string;
        readonly #slug: string | null = null;
        readonly #blocking: boolean = true;
        readonly #controller = new AbortController();
        readonly #surface?: { surfaceId: string; epoch: string };
        #onStop?: Callback | null;
        #onHide?: Callback | null;
        #closing = false;
        readonly ready: Promise<void>;
        constructor({ slug = null, blocking = true, toastMode = ToastMode.STOPPABLE, message = 'Generating...', title = '', stopTooltip = 'Stop', onStop, onHide, overlayContent, predisposed }: Options = {}) {
            host.assertActive();
            if (predisposed) { this.ready = Promise.resolve(); return; }
            if (overlayContent != null) throw new ApiError(422, 'unsupported', 'Custom loader overlay DOM is unavailable on a native display.');
            if (typeof blocking !== 'boolean' || (slug != null && typeof slug !== 'string') || typeof message !== 'string' || message.length > 65536 || typeof title !== 'string' || title.length > 8192 || typeof stopTooltip !== 'string' || stopTooltip.length > 8192) throw Error('Invalid native loader options.');
            if (onStop != null && typeof onStop !== 'function' || onHide != null && typeof onHide !== 'function') throw Error('Loader callbacks must be functions.');
            this.#id = `loader_${++sequence}`;
            this.#slug = slug;
            this.#blocking = blocking;
            const status = display.api.nativeDisplay.getSurface();
            if (!status.connected) throw new ApiError(409, 'conflict', 'Action loaders require a connected native display.');
            if (active().length >= 16) throw Error('Hide an active loader before showing another.');
            this.#surface = status.handle;
            this.#onStop = onStop;
            this.#onHide = onHide;
            handles.set(this.#id, this);
            const mode = toastMode === 'none' || toastMode === 'static' ? toastMode : 'stoppable';
            this.ready = display.showLoader(status.handle, message, title, { blocking, mode, stopTooltip }, this.#controller.signal, () => { void this.stop().catch(report); });
            void this.ready.catch(() => {
                if (!this.#controller.signal.aborted) {
                    this.retire();
                    host.diagnostic('Native loader could not be displayed.');
                }
            });
        }
        get id() { return this.#id; }
        get slug() { return this.#slug; }
        get isBlocking() { return this.#blocking; }
        get isActive() {
            if (handles.get(this.#id) !== this || !this.#surface) return false;
            if (display.isCurrent(this.#surface)) return true;
            this.retire();
            return false;
        }
        retire() {
            handles.delete(this.#id);
            this.#onStop = this.#onHide = undefined;
            this.#controller.abort();
        }
        async #close(stop: boolean) {
            if (this.#closing || !this.isActive) return;
            this.#closing = true;
            try {
                if (stop && !this.#onStop) await host.emit('generation_stopped', []);
                else await (stop ? this.#onStop : this.#onHide)?.();
            } catch { report(); }
            finally { this.retire(); }
        }
        stop() { return this.#close(true); }
        hide() { return this.#close(false); }
    }
    const loader = Object.freeze({
        Handle, ToastMode, active,
        show: (options?: Options) => new Handle(options),
        get(id: string) { const handle = handles.get(id); return handle?.isActive ? handle : undefined; },
        isBlocking: () => active().some(handle => handle.isBlocking),
        async hide(handle?: Handle | null) {
            if (handle != null) {
                if (!(handle instanceof Handle) || !handle.isActive) return false;
                await handle.hide();
                return true;
            }
            const current = active();
            for (const item of current) await item.hide();
            return current.length > 0;
        },
    });
    return {
        loader,
        showLoader() {
            void legacy?.hide();
            legacy = loader.show({ slug: 'legacy-loader', toastMode: ToastMode.NONE });
        },
        async hideLoader() { const item = legacy; legacy = undefined; await item?.hide(); },
        dispose() { for (const handle of handles.values()) handle.retire(); display.dispose(); },
    };
}
