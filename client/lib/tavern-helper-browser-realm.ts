const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_TIMER_DELAY = 2_147_483_647;

type RealmEnvelope = { channel?: unknown; type?: unknown };
export type BrowserExecutionRealmOptions = {
    container: HTMLElement;
    document: string;
    channel: string;
    onMessage: (message: unknown) => void;
    onFailure: (error: Error) => void;
    leaseExpiresAt: number;
    resourceBaseUrl?: string;
    downloadsEnabled?: boolean;
};
export type BrowserExecutionRealm = {
    send(message: object): boolean;
    dispose(): void;
    readonly isDisposed: boolean;
    renewLease(expiresAt: number): boolean;
};

function isRealmEnvelope(value: unknown): value is RealmEnvelope {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function serializedSizeWithinLimit(value: unknown): boolean {
    let serialized: string | undefined;
    try { serialized = JSON.stringify(value); } catch { return false; }
    if (typeof serialized !== 'string' || serialized.length > MAX_MESSAGE_BYTES) return false;
    let bytes = 0;
    for (let index = 0; index < serialized.length; index++) {
        const code = serialized.charCodeAt(index);
        if (code < 0x80) bytes++;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && index + 1 < serialized.length && serialized.charCodeAt(index + 1) >= 0xdc00 && serialized.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
        else bytes += 3;
        if (bytes > MAX_MESSAGE_BYTES) return false;
    }
    return true;
}

function dataUrl(html: string): string {
    const bytes = new TextEncoder().encode(html);
    const pieces: string[] = [];
    const chunkSize = 32_766; // divisible by three so independently encoded chunks concatenate cleanly
    for (let start = 0; start < bytes.length; start += chunkSize) {
        const end = Math.min(start + chunkSize, bytes.length);
        let binary = '';
        for (let index = start; index < end; index++) binary += String.fromCharCode(bytes[index]);
        pieces.push(btoa(binary));
    }
    return `data:text/html;charset=utf-8;base64,${pieces.join('')}`;
}

function documentPolicy(html: string): { nonce: string; networkEnabled: boolean; policy: string } {
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/i.exec(html)?.[1];
    const nonce = policy && /(?:^|;)\s*script-src\s+'nonce-([0-9a-f]{32})'/i.exec(policy)?.[1];
    if (!nonce || !policy) throw new TypeError('Browser realm document must carry its generated script nonce.');
    return { nonce: nonce.toLowerCase(), networkEnabled: /(?:^|;)\s*connect-src http: https: ws: wss:(?: blob: data:)?(?:;|$)/.test(policy), policy };
}

function randomNonce(ownerWindow: Window): string {
    const bytes = ownerWindow.crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function resourceDocument(html: string, baseUrl: string | undefined): { html: string; origin?: string } {
    if (baseUrl === undefined) return { html };
    if (typeof baseUrl !== 'string' || baseUrl.length > 8192 || /[\u0000-\u0020\u007f\\]/.test(baseUrl)) throw new TypeError('Browser resource base must be a public HTTP(S) origin.');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError('Browser resource base must not contain credentials, query or fragment.');
    const { policy, networkEnabled } = documentPolicy(html);
    if (!networkEnabled) return { html };
    const origin = url.origin;
    const restrictedPolicy = policy.replace(/(?:^|;)\s*base-uri\s+[^;]*/gi, '') + `; base-uri ${origin}`;
    const meta = `<meta http-equiv="Content-Security-Policy" content="${restrictedPolicy}"><base href="${origin}/">`;
    return { html: html.replace(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/i, meta), origin };
}

function shellDocument(innerDocument: string, channel: string, shellNonce: string, resourceOrigin?: string): string {
    const { nonce: sourceNonce, networkEnabled, policy } = documentPolicy(innerDocument);
    const channelSource = JSON.stringify(channel).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    // Keep both navigations small. A full vendor bundle in a nested data URL can
    // exceed Chrome's navigation limit. Writing inside the separately seeded data
    // document retains its opaque origin, distinct from this trusted relay.
    const seedScript = `(() => {
const embedding = window.parent;
const channel = ${channelSource};
let received = false;
const receive = event => {
    const data = event.data;
    if (received || event.source !== embedding || !data || data.channel !== channel || data.type !== 'bootstrap-document' || typeof data.document !== 'string' || data.document.length > ${MAX_MESSAGE_BYTES}) return;
    received = true;
    window.removeEventListener('message', receive);
    document.open(); document.write(data.document); document.close();
};
window.addEventListener('message', receive);
embedding.postMessage({ channel, type: 'bootstrap-ready' }, '*');
})();`;
    const seed = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><script nonce="${sourceNonce}">${seedScript}</script></body></html>`;
    const innerUrl = JSON.stringify(dataUrl(seed));
    const script = `(() => {
const embedding = window.parent;
const channel = ${channelSource};
const innerUrl = ${innerUrl};
const inboundTypes = new Set(['provider-status', 'generation-state', 'collect-prompts', 'result', 'chat-view']);
const outboundTypes = new Set(['diagnostic', 'dirty', 'resource', 'save', 'ready', 'prompt-snapshot', 'realm-lifecycle', 'bootstrap-ready']);
let bootstrapped = false;
function validMessage(value, allowedTypes) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.channel !== channel || !allowedTypes.has(value.type)) return false;
    let serialized;
    try { serialized = JSON.stringify(value); } catch { return false; }
    return typeof serialized === 'string' && serialized.length <= ${MAX_MESSAGE_BYTES};
}
const inner = document.createElement('iframe');
inner.setAttribute('title', 'Extension runtime');
inner.referrerPolicy = 'no-referrer';
window.addEventListener('message', event => {
    if (event.source === embedding && event.data?.channel === channel && event.data.type === 'bootstrap-document') {
        if (bootstrapped || typeof event.data.document !== 'string' || event.data.document.length > ${MAX_MESSAGE_BYTES}) return;
        bootstrapped = true;
        inner.contentWindow?.postMessage(event.data, '*');
    } else if (event.source === embedding && validMessage(event.data, inboundTypes)) inner.contentWindow?.postMessage(event.data, '*');
    else if (event.source === inner.contentWindow && validMessage(event.data, outboundTypes)) embedding.postMessage(event.data, '*');
});
inner.src = innerUrl;
document.body.append(inner);
})();`;
    // The seeded data document inherits this policy as well as its own. Keep
    // source Handlebars compilation enabled through both isolation layers.
    const csp = [
        "default-src 'none'",
        `script-src 'nonce-${shellNonce}' 'nonce-${sourceNonce}' 'unsafe-eval' blob:${networkEnabled ? ' http: https:' : ''}`,
        `style-src 'unsafe-inline' blob:${networkEnabled ? ' http: https:' : ''}`,
        `connect-src ${networkEnabled ? 'http: https: ws: wss: blob: data:' : "'none'"}`,
        `img-src data: blob:${networkEnabled ? ' http: https:' : ''}`,
        `font-src data: blob:${networkEnabled ? ' http: https:' : ''}`,
        `media-src ${networkEnabled ? 'data: blob: http: https:' : "'none'"}`,
        `worker-src ${networkEnabled ? 'blob: http: https:' : "'none'"}`,
        "object-src 'none'",
        "form-action 'none'",
        'frame-src data: blob:',
        resourceOrigin ? `base-uri ${resourceOrigin}` : "base-uri 'none'",
    ].join('; ');
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{width:100%;height:100%;margin:0;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><script nonce="${shellNonce}">${script}</script></body></html>`;
}

/** Creates one opaque-origin browser realm. Disposal is terminal; nothing retries or reloads. */
export function createBrowserExecutionRealm(options: BrowserExecutionRealmOptions): BrowserExecutionRealm {
    const { container, document: inputHtml, channel, onMessage, onFailure } = options;
    if (typeof inputHtml !== 'string') throw new TypeError('Browser realm document must be an HTML string.');
    const { html, origin } = resourceDocument(inputHtml, options.resourceBaseUrl);
    if (typeof channel !== 'string' || channel.length === 0 || channel.length > 256) throw new TypeError('Browser realm channel is invalid.');
    if (!Number.isFinite(options.leaseExpiresAt) || options.leaseExpiresAt <= Date.now()) throw new RangeError('Browser realm lease is already expired.');
    const bootstrapEnvelope = { channel, type: 'bootstrap-document', document: html };
    if (!serializedSizeWithinLimit(bootstrapEnvelope)) throw new RangeError('Browser extension document exceeds its 32 MiB transport limit.');
    const ownerWindow = container.ownerDocument.defaultView;
    if (!ownerWindow) throw new TypeError('Browser realm requires a live owner document.');

    const iframe = container.ownerDocument.createElement('iframe');
    iframe.className = 'extension-ui-frame';
    iframe.setAttribute('title', 'Isolated browser extension');
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin' + (options.downloadsEnabled === true ? ' allow-downloads' : ''));
    iframe.referrerPolicy = 'no-referrer';
    iframe.src = dataUrl(shellDocument(html, channel, randomNonce(ownerWindow), origin));

    let disposed = false;
    let readyReceived = false;
    let bootstrapSent = false;
    let leaseExpiresAt = options.leaseExpiresAt;
    let leaseTimer: ReturnType<typeof setTimeout> | undefined;

    const clearLeaseTimer = () => {
        if (leaseTimer !== undefined) clearTimeout(leaseTimer);
        leaseTimer = undefined;
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        clearLeaseTimer();
        ownerWindow.removeEventListener('message', receiveMessage);
        ownerWindow.removeEventListener('pagehide', ownerPagehide);
        ownerWindow.removeEventListener('freeze', ownerFreeze);
        iframe.remove();
    };
    const fail = (error: Error) => {
        if (disposed) return;
        dispose();
        try { onFailure(error); } catch { /* owner failure handlers cannot undo realm disposal */ }
    };
    const scheduleLease = () => {
        clearLeaseTimer();
        if (disposed) return;
        const remaining = leaseExpiresAt - Date.now();
        if (remaining <= 0) {
            fail(new Error('Browser extension realm lease expired.'));
            return;
        }
        leaseTimer = setTimeout(() => {
            if (Date.now() >= leaseExpiresAt) fail(new Error('Browser extension realm lease expired.'));
            else scheduleLease();
        }, Math.min(remaining, MAX_TIMER_DELAY));
    };
    const receiveMessage = (event: MessageEvent) => {
        if (disposed || event.source !== iframe.contentWindow || !isRealmEnvelope(event.data) || event.data.channel !== channel) return;
        if (Date.now() >= leaseExpiresAt) {
            fail(new Error('Browser extension realm lease expired.'));
            return;
        }
        if (!serializedSizeWithinLimit(event.data)) {
            fail(new RangeError('Browser extension realm message exceeds 32 MiB.'));
            return;
        }
        if (event.data.type === 'bootstrap-ready') {
            if (bootstrapSent) return;
            bootstrapSent = true;
            try { iframe.contentWindow?.postMessage(bootstrapEnvelope, '*'); }
            catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
            return;
        }
        if (event.data.type === 'realm-lifecycle') {
            const lifecycle = event.data as { type?: unknown; event?: unknown };
            fail(new Error(`Browser extension realm ended${typeof lifecycle.event === 'string' ? ` (${lifecycle.event})` : ''}.`));
            return;
        }
        if (event.data.type === 'ready') {
            if (readyReceived) return;
            readyReceived = true;
        }
        try { onMessage(event.data); } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    };
    const ownerPagehide = () => fail(new Error('Browser extension realm owner page was hidden.'));
    const ownerFreeze = () => fail(new Error('Browser extension realm owner page was frozen.'));

    ownerWindow.addEventListener('message', receiveMessage);
    ownerWindow.addEventListener('pagehide', ownerPagehide, { once: true });
    ownerWindow.addEventListener('freeze', ownerFreeze, { once: true });
    try {
        container.appendChild(iframe);
        scheduleLease();
    } catch (error) {
        dispose();
        throw error;
    }

    return {
        send(message) {
            if (disposed || !message || typeof message !== 'object' || !iframe.contentWindow) return false;
            if (Date.now() >= leaseExpiresAt) {
                fail(new Error('Browser extension realm lease expired.'));
                return false;
            }
            const envelope = { ...message, channel };
            if (!serializedSizeWithinLimit(envelope)) {
                fail(new RangeError('Browser extension host message exceeds 32 MiB.'));
                return false;
            }
            try {
                iframe.contentWindow.postMessage(envelope, '*');
                return true;
            } catch (error) {
                fail(error instanceof Error ? error : new Error(String(error)));
                return false;
            }
        },
        dispose,
        get isDisposed() { return disposed; },
        renewLease(expiresAt) {
            if (disposed) return false;
            const now = Date.now();
            if (now >= leaseExpiresAt) {
                fail(new Error('Browser extension realm lease expired.'));
                return false;
            }
            if (!Number.isFinite(expiresAt)) throw new RangeError('Browser realm lease expiry must be a finite timestamp.');
            if (expiresAt <= now) {
                leaseExpiresAt = expiresAt;
                scheduleLease();
                return false;
            }
            leaseExpiresAt = expiresAt;
            scheduleLease();
            return !disposed;
        },
    };
}
