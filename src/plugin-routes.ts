const loadedPluginRouters: Map<string, any> = new Map();

export function registerServerPluginRouter(id: string, router: any) {
    loadedPluginRouters.set(id, router);
}

export function clearServerPluginRouters() {
    loadedPluginRouters.clear();
}

/**
 * Invoke one already-loaded server plugin router in-process. This gives the
 * authenticated browser bridge a bounded plugin-native endpoint without
 * exposing the companion capability or requiring another network listener.
 */
export async function invokeServerPluginRoute(id: string, method: string, routePath: string, body?: unknown): Promise<{ status: number; contentType: string; body: string } | null> {
    if (!/^[a-z0-9_-]+$/.test(id)) throw new TypeError('Invalid server plugin ID.');
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new TypeError('Invalid server plugin method.');
    if (typeof routePath !== 'string' || !routePath.startsWith('/') || routePath.includes('..') || /[?#\u0000-\u001f\u007f]/.test(routePath)) throw new TypeError('Invalid server plugin route.');
    const router = loadedPluginRouters.get(id);
    if (!router) return null;
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (value: { status: number; contentType: string; body: string }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => finish({ status: 504, contentType: 'text/plain', body: 'Server plugin timed out.' }), 10_000);
        timer.unref?.();
        const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
        let output = '';
        const req = {
            method, url: routePath, originalUrl: routePath, baseUrl: '',
            headers, body: body === undefined ? {} : body, query: {}, params: {}, cookies: {},
            get(name: string) { return headers[String(name).toLowerCase()]; },
            header(name: string) { return this.get(name); },
            accepts() { return true; },
        };
        const response = {
            statusCode: 200,
            status(code: number) { this.statusCode = code; return this; },
            setHeader(name: string, value: unknown) { headers[String(name).toLowerCase()] = String(value); return this; },
            set(name: string | Record<string, string>, value?: unknown) {
                if (typeof name === 'object') for (const [key, item] of Object.entries(name)) headers[key.toLowerCase()] = String(item);
                else headers[String(name).toLowerCase()] = String(value);
                return this;
            },
            header(name: string, value: unknown) { return this.set(name, value); },
            getHeader(name: string) { return headers[String(name).toLowerCase()]; },
            removeHeader(name: string) { delete headers[String(name).toLowerCase()]; },
            type(value: string) { headers['content-type'] = String(value); return this; },
            json(value: unknown) {
                if (!headers['content-type']) headers['content-type'] = 'application/json';
                return this.end(JSON.stringify(value));
            },
            send(value: unknown) {
                if (value === undefined || value === null) return this.end('');
                if (typeof value === 'string' || Buffer.isBuffer(value)) return this.end(value);
                if (!headers['content-type']) headers['content-type'] = 'application/json';
                return this.end(JSON.stringify(value));
            },
            sendStatus(code: number) { this.statusCode = code; return this.send(String(code)); },
            write(value: unknown) { output += typeof value === 'string' || Buffer.isBuffer(value) ? String(value) : JSON.stringify(value); return true; },
            end(value?: unknown) {
                if (value !== undefined) this.write(value);
                finish({ status: this.statusCode, contentType: headers['content-type'] || '', body: output });
                return this;
            },
        };
        try {
            const handled = router(req, response, (error?: unknown) => finish({
                status: error ? 500 : 404, contentType: error ? 'text/plain' : '',
                body: error ? (error instanceof Error ? error.message : String(error)) : '',
            }));
            if (handled && typeof handled.then === 'function') {
                void handled.catch((error: unknown) => finish({
                    status: 500, contentType: 'text/plain',
                    body: error instanceof Error ? error.message : String(error),
                }));
            }
        } catch (error) {
            if (!settled) { settled = true; clearTimeout(timer); reject(error); }
        }
    });
}
