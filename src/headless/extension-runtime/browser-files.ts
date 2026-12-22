type SourceFileHost = {
    dataEnabled: boolean;
    writeEnabled: boolean;
    request: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
    emitFileDeleted: (url: string) => Promise<unknown>;
    emitMediaDeleted: (url: string) => Promise<unknown>;
};

export type BrowserSourceFileBridge = {
    fetch: (input: unknown, init?: RequestInit) => Promise<Response> | undefined;
    getRequestHeaders: (options?: { omitContentType?: boolean }) => { 'Content-Type'?: string };
    uploadFileAttachment: (fileName: string, base64Data: string) => Promise<string | undefined>;
    saveBase64AsFile: (data: string, subFolder: string, fileName: string, format: string) => Promise<string>;
    deleteFileFromServer: (url: string, silent?: boolean) => Promise<boolean>;
    deleteMediaFromServer: (url: string, silent?: boolean) => Promise<boolean>;
};

/** Serialized into the owning browser; legacy source URLs never reach backend routes. */
export function installBrowserFiles(w: any, host: SourceFileHost): BrowserSourceFileBridge {
    const document = w.document;
    const Response = w.Response;
    const Request = w.Request;
    let retired = false;
    const retire = () => { retired = true; };
    w.addEventListener('pagehide', retire, { once: true });
    w.addEventListener('freeze', retire, { once: true });
    function assertActive(write = false) {
        if (retired || w.document !== document || document?.defaultView !== w || w.parent !== w) throw Error('Source file owner was stopped or replaced. Do not replay file operations.');
        if (!host.dataEnabled) throw Error('Source file access requires account-data approval.');
        if (write && !host.writeEnabled) throw Error('Uploading or replacing account files, or deleting account files or media, requires independent files approval.');
    }
    function getRequestHeaders({ omitContentType = false } = {}): Record<string, string> {
        assertActive();
        // Capability authentication stays in the parent. No provider/CSRF tokens cross the realm.
        return omitContentType ? {} : { 'Content-Type': 'application/json' };
    }
    async function managedFetch(input: unknown, init: RequestInit | undefined, path: string, upload: boolean, remove: boolean) {
        assertActive(upload || remove);
        if (typeof Response !== 'function') throw Error('The owning browser Response implementation is unavailable.');
        const request = typeof Request === 'function' && input instanceof Request ? input as Request : undefined;
        const method = String(init?.method ?? request?.method ?? 'GET').toUpperCase();
        if (!upload && !remove) {
            if (method !== 'GET') throw Error('Source account files support GET reads only.');
            const value = await host.request('files.read', { url: path });
            assertActive();
            if (value === null) return new Response('File not found.', { status: 404 });
            if (!value || typeof value !== 'object') throw Error('Invalid source file response.');
            const file = value as Record<string, unknown>;
            if (typeof file.dataBase64 !== 'string' || typeof file.mimeType !== 'string' || !Number.isSafeInteger(file.byteLength) || (file.byteLength as number) < 0 || (file.byteLength as number) > 4 * 1024 * 1024 || file.dataBase64.length > 4 * Math.ceil(4 * 1024 * 1024 / 3) || file.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.dataBase64)) throw Error('Invalid or oversized source file response. Nothing has been truncated.');
            const binary = w.atob(file.dataBase64);
            if (binary.length !== file.byteLength) throw Error('Source file byte length changed in transit.');
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            return new Response(bytes, { headers: { 'Content-Type': file.mimeType, 'Content-Length': String(bytes.length) } });
        }
        if (method !== 'POST') throw Error('Source file mutations require POST.');
        const body = init?.body !== undefined ? init.body : request ? await request.text() : undefined;
        assertActive(true);
        if (typeof body !== 'string' || body.length > 6 * 1024 * 1024) throw Error('Source file mutations require bounded JSON text.');
        const value: unknown = JSON.parse(body);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Source file mutation must be a JSON object.');
        const args = value as Record<string, unknown>;
        if (upload) {
            if (path === '/api/images/upload') {
                const fields = ['image', 'format', 'ch_name', 'filename'];
                if (Object.keys(args).length !== fields.length || fields.some(key => typeof args[key] !== 'string') || Object.keys(args).some(key => !fields.includes(key))) throw Error('Source media upload requires image, format, ch_name and filename.');
                const url = await host.request('media.upload', { dataBase64: args.image, format: args.format, subFolder: args.ch_name, fileName: args.filename });
                assertActive(true);
                if (typeof url !== 'string' || !/^\/user\/images\//.test(url)) throw Error('Invalid source media upload receipt. Inspect state; do not replay.');
                return new Response(JSON.stringify({ path: url }), { headers: { 'Content-Type': 'application/json' } });
            }
            if (Object.keys(args).length !== 2 || typeof args.name !== 'string' || typeof args.data !== 'string') throw Error('Source file upload requires only name and base64 data.');
            const name = await host.request('files.upload', { name: args.name, data: args.data });
            assertActive(true);
            if (typeof name !== 'string' || name !== args.name) throw Error('Invalid source file upload receipt. Inspect state; do not replay.');
            return new Response(JSON.stringify({ path: `/users/files/${name}` }), { headers: { 'Content-Type': 'application/json' } });
        }
        const media = path === '/api/images/delete';
        if (Object.keys(args).length !== 1 || typeof args.path !== 'string' || !(media ? /^\/?user\/images\// : /^\/users?\/files\//).test(args.path)) throw Error('Source deletion requires only an owned file or image path.');
        const deleted = await host.request(media ? 'media.delete' : 'files.delete', media ? { url: args.path } : { name: args.path.replace(/^\/users?\/files\//, '') });
        assertActive(true);
        if (typeof deleted !== 'boolean') throw Error('Invalid source file deletion receipt. Inspect state; do not replay.');
        return new Response(deleted ? '{}' : 'File not found.', { status: deleted ? 200 : 404, headers: { 'Content-Type': 'application/json' } });
    }
    function fetch(input: unknown, init?: RequestInit): Promise<Response> | undefined {
        const url = typeof Request === 'function' && input instanceof Request ? (input as Request).url : String(input);
        const path = url.replace(/^https:\/\/extension\.invalid(?=\/)/, '');
        const upload = path === '/api/files/upload' || path === '/api/images/upload';
        const remove = path === '/api/files/delete' || path === '/api/images/delete';
        if (!upload && !remove && !/^\/?users?\/files\//.test(path)) return undefined;
        return managedFetch(input, init, path, upload, remove);
    }
    const report = (error: unknown, title: string) => {
        assertActive();
        w.toastr?.error(String(error), title);
        w.console?.error(title, error);
    };
    async function uploadFileAttachment(fileName: string, base64Data: string): Promise<string | undefined> {
        try {
            const response = await fetch('/api/files/upload', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ name: fileName, data: base64Data }) })!;
            if (!response.ok) throw Error(await response.text());
            const result = await response.json();
            assertActive();
            return result.path;
        } catch (error) { report(error, 'Could not upload file'); return undefined; }
    }
    async function saveBase64AsFile(data: string, subFolder: string, fileName: string, format: string): Promise<string> {
        const response = await fetch('/api/images/upload', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ image: data, format, ch_name: subFolder, filename: String(fileName).replace(/\./g, '_') }) })!;
        const result = await response.json();
        assertActive(true);
        return result.path;
    }
    async function deleteFromServer(url: string, silent: boolean, media: boolean): Promise<boolean> {
        try {
            const response = await fetch(media ? '/api/images/delete' : '/api/files/delete', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ path: url }) })!;
            if (!response.ok) {
                if (!silent) throw Error(await response.text());
                assertActive();
                return false;
            }
            assertActive();
            await (media ? host.emitMediaDeleted(url) : host.emitFileDeleted(url));
            assertActive();
            return true;
        } catch (error) { report(error, media ? 'Could not delete image' : 'Could not delete file'); return false; }
    }
    const deleteFileFromServer = (url: string, silent = false) => deleteFromServer(url, silent, false);
    const deleteMediaFromServer = (url: string, silent = false) => deleteFromServer(url, silent, true);
    return { fetch, getRequestHeaders, uploadFileAttachment, saveBase64AsFile, deleteFileFromServer, deleteMediaFromServer };
}
