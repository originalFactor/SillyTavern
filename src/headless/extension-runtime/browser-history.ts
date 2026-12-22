type SourceHistoryHost = {
    dataEnabled: boolean;
    request: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
};

export type BrowserSourceHistoryBridge = {
    fetch: (input: unknown, init?: RequestInit) => Promise<Response> | undefined;
    getPastCharacterChats: (characterId: string) => Promise<unknown>;
};


/** Binds only source history reads to the approved named native history operations. */
export function installBrowserHistory(w: Window & typeof globalThis, host: SourceHistoryHost): BrowserSourceHistoryBridge {
    const HISTORY_ENDPOINTS = ['/api/characters/chats', '/api/chats/get', '/api/chats/group/get'] as const;
    const MAX_HISTORY_REQUEST_BYTES = 64 * 1024;
    const document = w.document;
    const Request = w.Request;
    const Response = w.Response;
    let retired = false;
    const retire = () => { retired = true; };
    w.addEventListener('pagehide', retire, { once: true });
    w.addEventListener('freeze', retire, { once: true });

    function assertActive() {
        if (retired || w.document !== document || document?.defaultView !== w || !Object.is(w.parent, w)) throw Error('Source history owner was stopped or replaced. Do not replay history operations.');
        if (!host.dataEnabled) throw Error('Source history access requires account-data approval.');
    }

    function characterIdFromAvatar(avatar: string) {
        return avatar.endsWith('.png') ? avatar.slice(0, -4) : avatar;
    }

    async function readJsonBody(init: RequestInit | undefined, request: Request | undefined) {
        const body = init?.body !== undefined ? init.body : request ? await request.text() : undefined;
        assertActive();
        if (typeof body !== 'string' || body.length > MAX_HISTORY_REQUEST_BYTES) throw Error('Source history reads require bounded JSON text.');
        const value: unknown = JSON.parse(body);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Source history request must be a JSON object.');
        return value as Record<string, unknown>;
    }

    async function managedFetch(input: unknown, init: RequestInit | undefined, path: string) {
        assertActive();
        if (typeof Response !== 'function') throw Error('The owning browser Response implementation is unavailable.');
        const request = typeof Request === 'function' && input instanceof Request ? input as Request : undefined;
        const method = String(init?.method ?? request?.method ?? 'GET').toUpperCase();
        if (method !== 'POST') throw Error('Source history reads require POST.');
        const args = await readJsonBody(init, request);
        assertActive();

        let operation: string;
        let requestArgs: Record<string, unknown>;
        if (path === '/api/characters/chats') {
            if (Object.keys(args).length !== 1 || typeof args.avatar_url !== 'string' || !args.avatar_url) throw Error('Source character history requires only an avatar URL.');
            operation = 'history.brief';
            requestArgs = { characterId: characterIdFromAvatar(args.avatar_url) };
        } else if (path === '/api/chats/get') {
            if (Object.keys(args).length !== 3 || typeof args.ch_name !== 'string' || typeof args.file_name !== 'string' || !args.file_name || typeof args.avatar_url !== 'string' || !args.avatar_url) throw Error('Source character chat reads require only the source character, filename, and avatar fields.');
            operation = 'history.read';
            requestArgs = { kind: 'character', characterId: characterIdFromAvatar(args.avatar_url), chatId: args.file_name };
        } else {
            if (Object.keys(args).length !== 1 || typeof args.id !== 'string' || !args.id) throw Error('Source group chat reads require only a chat ID.');
            operation = 'history.read';
            requestArgs = { kind: 'group', chatId: args.id };
        }

        const value = await host.request(operation, requestArgs);
        assertActive();
        if (!Array.isArray(value)) throw Error('Invalid source history response.');
        return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    }

    function fetch(input: unknown, init?: RequestInit): Promise<Response> | undefined {
        const url = typeof Request === 'function' && input instanceof Request ? (input as Request).url : String(input);
        const path = url.replace(/^https:\/\/extension\.invalid(?=\/)/, '');
        const endpoint = HISTORY_ENDPOINTS.find(item => path === item || path.startsWith(`${item}?`) || path.startsWith(`${item}#`) || path.startsWith(`${item}/`));
        if (!endpoint) return undefined;
        if (path !== endpoint) return Promise.reject(Error('Source history requests must use an exact allowlisted endpoint.'));
        return managedFetch(input, init, endpoint);
    }

    async function getPastCharacterChats(characterId: string): Promise<unknown> {
        assertActive();
        if (typeof characterId !== 'string' || !characterId || characterId.length > 4096) throw Error('Invalid source character history ID.');
        const value = await host.request('history.brief', { characterId });
        assertActive();
        if (!Array.isArray(value)) throw Error('Invalid source history response.');
        return value;
    }

    return { fetch, getPastCharacterChats };
}
