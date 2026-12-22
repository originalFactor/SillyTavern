import * as vm from 'node:vm';

const MODULE_BYTES = 2 * 1024 * 1024;
const GRAPH_BYTES = 16 * 1024 * 1024;
const MODULE_COUNT = 128;
const FETCH_TIMEOUT = 10_000;
const REDIRECTS: Record<number, true | undefined> = { 301: true, 302: true, 303: true, 307: true, 308: true };
const JAVASCRIPT_TYPES: Record<string, true | undefined> = {
    'text/javascript': true, 'application/javascript': true, 'text/ecmascript': true, 'application/ecmascript': true,
    'text/x-javascript': true, 'application/x-javascript': true,
    'application/x-ecmascript': true, 'text/x-ecmascript': true, 'text/jscript': true, 'text/livescript': true,
    'text/javascript1.0': true, 'text/javascript1.1': true, 'text/javascript1.2': true,
    'text/javascript1.3': true, 'text/javascript1.4': true, 'text/javascript1.5': true,
};

class ModuleLoadError extends Error {}

function label(identifier: string): string {
    return identifier.startsWith('data:') ? 'data: JavaScript module' : identifier;
}

/** A private native ESM graph belonging to one script and its VM context. */
export class NativeScriptModules {
    private disposed = false;
    private prepared = false;
    private bytes = 0;
    private count = 0;
    private readonly loads = new Map<string, Promise<vm.SourceTextModule>>();
    private readonly finalLoads = new Map<string, Promise<vm.SourceTextModule>>();
    private readonly evaluations = new WeakMap<vm.SourceTextModule, Promise<void>>();
    private readonly controllers = new Set<AbortController>();
    private linking: Promise<void> = Promise.resolve();

    constructor(
        private readonly context: vm.Context,
        private readonly identifier: string,
        private readonly assertActive: () => void,
        private readonly readBlob?: (url: string) => Blob | undefined,
    ) {
        if (typeof vm.SourceTextModule !== 'function') {
            throw new ModuleLoadError('Native script modules require Node.js --experimental-vm-modules (vm.SourceTextModule is unavailable).');
        }
    }

    async prepare(source: string): Promise<vm.SourceTextModule> {
        this.checkActive();
        if (this.prepared) throw new ModuleLoadError('The native script module graph has already been prepared.');
        this.prepared = true;
        this.reserveModule();
        this.addBytes(Buffer.byteLength(source), 0);
        // Match JS-Slash-Runner's whole-document Markdown fence handling, only for the root script.
        const content = source.match(/^\s*```[^\n]*\n(.*)\n```\s*$/is)?.[1] ?? source;
        const root = this.createModule(content, this.identifier);
        await this.link(root);
        this.checkActive();
        return root;
    }

    dispose(): void {
        this.disposed = true;
        for (const controller of this.controllers) controller.abort();
        this.controllers.clear();
        this.loads.clear();
        this.finalLoads.clear();
    }

    private checkActive(): void {
        if (this.disposed) throw new ModuleLoadError('The native script module owner is disposed.');
        this.assertActive();
    }

    private reserveModule(): void {
        this.checkActive();
        if (this.count >= MODULE_COUNT) throw new ModuleLoadError(`Native script module graph exceeds ${MODULE_COUNT} modules.`);
        this.count++;
    }

    private addBytes(bytes: number, moduleBytes: number): void {
        if (moduleBytes + bytes > MODULE_BYTES) throw new ModuleLoadError('Native script module exceeds the 2 MiB size limit.');
        if (this.bytes + bytes > GRAPH_BYTES) throw new ModuleLoadError('Native script module graph exceeds the 16 MiB size limit.');
        this.bytes += bytes;
    }

    private createModule(source: string, identifier: string): vm.SourceTextModule {
        this.checkActive();
        try {
            return new vm.SourceTextModule(source, {
                context: this.context,
                identifier,
                initializeImportMeta: (meta) => {
                    this.checkActive();
                    meta.url = identifier;
                },
                importModuleDynamically: async (specifier, referencingModule, attributes) => {
                    this.checkActive();
                    if (Object.keys(attributes).length) throw new ModuleLoadError('Unsupported module import attributes. Native scripts support JavaScript modules only, not JSON or CSS modules.');
                    const module = await this.load(this.resolve(specifier, referencingModule.identifier));
                    this.checkActive();
                    await this.link(module);
                    this.checkActive();
                    let evaluation = this.evaluations.get(module);
                    if (!evaluation) {
                        evaluation = module.evaluate({ timeout: 30_000 }).then(() => { this.checkActive(); });
                        this.evaluations.set(module, evaluation);
                    }
                    await evaluation;
                    this.checkActive();
                    return module;
                },
            });
        } catch {
            // VM syntax-error stacks can contain the source. Do not forward them to logs.
            throw new ModuleLoadError(`Invalid JavaScript module syntax in ${label(identifier)}.`);
        }
    }

    private async link(module: vm.SourceTextModule): Promise<void> {
        // Node links static dependencies recursively itself. Returning unlinked modules is
        // essential for cycles; only independent link operations need serialization.
        const operation = this.linking.then(async () => {
            this.checkActive();
            if (module.status !== 'unlinked') return;
            try {
                await module.link(async (specifier, referencingModule, extra) => {
                    this.checkActive();
                    if (Object.keys(extra.attributes).length) throw new ModuleLoadError('Unsupported module import attributes. Native scripts support JavaScript modules only, not JSON or CSS modules.');
                    const dependency = await this.load(this.resolve(specifier, referencingModule.identifier));
                    this.checkActive();
                    return dependency;
                });
            } catch (error) {
                this.checkActive();
                if (error instanceof ModuleLoadError) throw error;
                throw new ModuleLoadError('Unable to link native script module graph: missing export or invalid dependency.');
            }
            this.checkActive();
        });
        this.linking = operation.catch(() => {});
        await operation;
    }

    private resolve(specifier: string, parent: string): string {
        this.checkActive();
        let url: URL;
        try {
            if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(specifier)) {
                url = new URL(specifier);
            } else if (/^(?:\.\.?\/|\/|[?#])/.test(specifier)) {
                if (!/^https?:/.test(parent)) {
                    throw new ModuleLoadError('Unsupported relative or root-relative module import: the native script has no browser host base URL. Use an absolute HTTP(S), JavaScript data: or native-owned blob: URL.');
                }
                url = new URL(specifier, parent);
            } else {
                throw new ModuleLoadError('Unsupported bare module import. Native scripts accept only HTTP(S) URLs, relative imports from HTTP(S) modules, JavaScript data: and native-owned blob: URLs; there is no host package fallback.');
            }
        } catch (error) {
            if (error instanceof ModuleLoadError) throw error;
            throw new ModuleLoadError('Invalid native script module URL.');
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'data:' && url.protocol !== 'blob:') {
            throw new ModuleLoadError('Unsupported module URL scheme. Native scripts accept only HTTP(S), JavaScript data: and native-owned blob: URLs, not node:, file:, or javascript: URLs.');
        }
        if (url.username || url.password) throw new ModuleLoadError('Unsupported module URL credentials. Module requests must be anonymous.');
        if (url.protocol === 'data:') {
            const type = url.pathname.slice(0, url.pathname.indexOf(',')).split(';', 1)[0].toLowerCase();
            if (!Object.hasOwn(JAVASCRIPT_TYPES, type)) throw new ModuleLoadError('Unsupported data: module MIME type; a JavaScript MIME type is required.');
        }
        return url.href;
    }

    private load(identifier: string): Promise<vm.SourceTextModule> {
        this.checkActive();
        let pending = this.loads.get(identifier) ?? this.finalLoads.get(identifier);
        if (!pending) {
            pending = this.fetchModule(identifier);
            this.loads.set(identifier, pending);
        }
        return pending;
    }

    private blobResponse(identifier: string): Response {
        const blob = this.readBlob?.(identifier);
        if (!blob) throw new ModuleLoadError('The native module Blob URL is revoked, unknown or belongs to another runtime.');
        return new Response(blob);
    }

    private async fetchModule(identifier: string): Promise<vm.SourceTextModule> {
        let current = identifier;
        this.checkActive();
        const controller = new AbortController();
        this.controllers.add(controller);
        let expired = false;
        // One deadline covers all redirects and the final streamed response body.
        const timer = setTimeout(() => { expired = true; controller.abort(); }, FETCH_TIMEOUT);
        let abortListener: (() => void) | undefined;
        // Node 20 does not provide Promise.withResolvers().
        const aborted = new Promise<never>((_, reject) => {
            abortListener = () => reject(new ModuleLoadError(expired
                ? `Module request exceeded the 10 second deadline: ${label(current)}.`
                : 'The native script module owner is disposed.'));
            controller.signal.addEventListener('abort', abortListener, { once: true });
        });
        try {
            const module = await Promise.race([aborted, (async () => {
                for (let redirects = 0; ; redirects++) {
                    this.checkActive();
                    const existing = this.finalLoads.get(current);
                    if (existing) return existing;
                    const response = current.startsWith('blob:') ? this.blobResponse(current) : await fetch(current, {
                        redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
                        headers: { Accept: 'text/javascript, application/javascript' },
                    });
                    this.checkActive();
                    if (REDIRECTS[response.status]) {
                        void response.body?.cancel().catch(() => {});
                        if (redirects >= 5) throw new ModuleLoadError('Native script module request exceeded 5 redirects.');
                        const location = response.headers.get('location');
                        if (!location) throw new ModuleLoadError(`Module redirect has no Location header: ${label(current)}.`);
                        // Redirect locations are URL references, not JavaScript bare specifiers.
                        let destination: string;
                        try { destination = new URL(location, current).href; } catch { throw new ModuleLoadError('Invalid native script module redirect URL.'); }
                        const target = this.resolve(destination, current);
                        if (!/^https?:/.test(target)) throw new ModuleLoadError('Unsupported module redirect: HTTP(S) is required.');
                        current = target;
                        continue;
                    }
                    if (!response.ok) {
                        void response.body?.cancel().catch(() => {});
                        throw new ModuleLoadError(`Module request failed with HTTP ${response.status}: ${label(current)}.`);
                    }
                    const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
                    if (!mime || !Object.hasOwn(JAVASCRIPT_TYPES, mime)) {
                        void response.body?.cancel().catch(() => {});
                        throw new ModuleLoadError(`Unsupported module MIME type; a JavaScript MIME type is required: ${label(current)}.`);
                    }
                    let pending = this.finalLoads.get(current);
                    if (pending) {
                        void response.body?.cancel().catch(() => {});
                    } else {
                        this.reserveModule();
                        // Publish the final URL before reading the body so redirect aliases
                        // share one module identity, source budget, and evaluation.
                        pending = Promise.resolve().then(() => this.readModule(response, current, controller.signal));
                        this.finalLoads.set(current, pending);
                    }
                    return pending;
                }
            })()]);
            this.checkActive();
            return module;
        } catch (error) {
            this.checkActive();
            if (error instanceof ModuleLoadError) throw error;
            throw new ModuleLoadError(`Unable to load native script module: ${label(current)}.`);
        } finally {
            clearTimeout(timer);
            if (abortListener) controller.signal.removeEventListener('abort', abortListener);
            this.controllers.delete(controller);
            controller.abort();
        }
    }

    private async readModule(response: Response, identifier: string, signal: AbortSignal): Promise<vm.SourceTextModule> {
        this.checkActive();
        const reader = response.body?.getReader();
        if (!reader) return this.createModule('', identifier);
        const cancel = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const chunks: string[] = [];
        let bytes = 0;
        try {
            for (;;) {
                this.checkActive();
                signal.throwIfAborted();
                const chunk = await reader.read();
                this.checkActive();
                signal.throwIfAborted();
                if (chunk.done) break;
                this.addBytes(chunk.value.byteLength, bytes);
                bytes += chunk.value.byteLength;
                try { chunks.push(decoder.decode(chunk.value, { stream: true })); } catch { throw new ModuleLoadError(`Module is not valid UTF-8: ${label(identifier)}.`); }
            }
            try { chunks.push(decoder.decode()); } catch { throw new ModuleLoadError(`Module is not valid UTF-8: ${label(identifier)}.`); }
            this.checkActive();
            return this.createModule(chunks.join(''), identifier);
        } finally {
            signal.removeEventListener('abort', cancel);
            cancel();
            reader.releaseLock();
        }
    }
}
