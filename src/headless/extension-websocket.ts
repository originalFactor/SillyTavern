import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { readExtensionUi, readExtensionSettings, extensionTarget } from './extension-ui.js';
import { acquireLegacyTavernHelperRuntime } from './tavern-helper-runtime.js';
import { createExtensionVM } from './extension-vm.js';
import { createExtensionResourceReader, observeExtensionProviderStatus } from './extension-runtime/resources.js';
import { areHeadlessPluginHooksEnabled } from './plugin-runtime.js';
import { createExtensionBrowserIpcOperationId, extensionBrowserIpcQueueAvailable, isNextExtensionBrowserIpcSequence, parseExtensionBrowserIpcReceipt, parseExtensionBrowserIpcRequest, type ExtensionBrowserIpcRequest } from './extension-websocket-contract.js';
import { parseOfficeServerPlugin, probeOfficeServerPlugin } from './server-office-bridge.js';
import type { HeadlessSession } from './session.js';

const MAX_BYTES = 2 * 1024 * 1024;
type ExtensionBrowserIpcPending = { request: ExtensionBrowserIpcRequest; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** Browser clients authenticate in their first frame: capabilities never enter URLs. */
export function createExtensionWebSocket(token: string, port: number, directories: HeadlessSession['directories']) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BYTES, perMessageDeflate: false });
    const tokenBytes = Buffer.from(token, 'hex');
    wss.on('connection', (ws: any) => {
        if (wss.clients.size > 8) { ws.close(1013, 'Extension connection limit reached'); return; }
        const abort = new AbortController();
        let authenticated = false, runtime: ReturnType<typeof createExtensionVM> | undefined;
        let lastSeq = 0, pendingResources = 0, pendingSave = false;
        let stopStatus: (() => void) | undefined;
        let releaseLegacy: (() => void) | undefined;
        let ownerId = '', executionId = '', surfaceEpoch = '', grantRevision = '';
        let nextOperationSequence = 0;
        let selectedConversation: { characterId?: string; groupId?: string; chatId?: string } | undefined;
        const clientRequests = new Map<string, ExtensionBrowserIpcPending>();
        const startup = setTimeout(() => { if (!runtime) ws.close(1008, 'Extension authentication or startup timed out'); }, 30000);
        const authTimer = setTimeout(() => { if (!authenticated) ws.close(1008, 'Authentication required'); }, 5000);
        const send = (value: unknown) => {
            if (ws.readyState !== ws.OPEN) return;
            const text = JSON.stringify(value);
            if (Buffer.byteLength(text) > MAX_BYTES || ws.bufferedAmount > 4 * MAX_BYTES) { ws.close(1009, 'Extension output limit exceeded'); return; }
            ws.send(text);
        };
        const requestClient = (operation: ExtensionBrowserIpcRequest['operation'], args: object): Promise<unknown> => {
            if (abort.signal.aborted || !extensionBrowserIpcQueueAvailable(clientRequests.size)) return Promise.reject(Error('Client operation unavailable.'));
            return new Promise<unknown>((resolve, reject) => {
                const request = parseExtensionBrowserIpcRequest({
                    version: 1, type: 'operation-request', operation, operationId: createExtensionBrowserIpcOperationId(),
                    sequence: ++nextOperationSequence, ownerId, executionId, surfaceEpoch, grantRevision, selection: selectedConversation,
                    deadlineMs: 10_000, payload: args,
                });
                const timer = setTimeout(() => { clientRequests.delete(request.operationId); reject(Error('Client operation timed out. It was not retried.')); }, request.deadlineMs);
                clientRequests.set(request.operationId, { request, resolve, reject, timer });
                send({ ...request, type: 'client-request' });
            });
        };
        const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
            if (abort.signal.aborted) throw Error('Extension connection closed.');
            const headers = new Headers(init.headers);
            headers.set('Authorization', `Bearer ${token}`); headers.set('Content-Type', 'application/json');
            const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
                ...init, headers, redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
            });
            // Internal resource snapshots may exceed the DOM transport limit.
            const reader = response.body?.getReader();
            const chunks: Uint8Array[] = []; let size = 0;
            if (reader) {
                try {
                    while (true) {
                        const { value, done } = await reader.read(); if (done) break;
                        size += value.byteLength;
                        if (size > 32 * 1024 * 1024) { await reader.cancel(); throw Error('Extension resource exceeds 32 MiB.'); }
                        chunks.push(value);
                    }
                } finally { reader.releaseLock(); }
            }
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
            if (!response.ok) throw Error(payload?.error?.message ?? 'Extension resource operation failed. Inspect state before retrying a write.');
            return payload;
        };
        ws.on('message', async (raw: any) => {
            try {
                const message = JSON.parse(raw.toString('utf8'));
                if (!authenticated) {
                    const presented = typeof message?.token === 'string' && /^[0-9a-f]{64}$/.test(message.token) ? Buffer.from(message.token, 'hex') : Buffer.alloc(0);
                    if (message?.type !== 'open' || presented.length !== tokenBytes.length || !crypto.timingSafeEqual(presented, tokenBytes)) { ws.close(1008, 'Invalid capability'); return; }
                    authenticated = true; clearTimeout(authTimer);
                    if (typeof message.extensionId !== 'string' || message.extensionId.length > 256 || typeof message.locale !== 'string' || message.locale.length > 64) throw Error('Invalid extension session.');
                    const id = message.extensionId;
                    const session = { directories } as HeadlessSession;
                    if (extensionTarget(session, id).isTavernHelper) releaseLegacy = acquireLegacyTavernHelperRuntime(session, () => { runtime?.close(); abort.abort(); ws.close(1000, 'Native Tavern Helper mode selected'); });
                    const bundle = await readExtensionUi(session, id);
                    if (abort.signal.aborted) return;
                    const settings = readExtensionSettings(session, id);
                    let revision = settings.revision;
                    ownerId = crypto.randomUUID(); executionId = crypto.randomUUID(); surfaceEpoch = crypto.randomUUID(); grantRevision = settings.revision;
                    const readOnly = message.readOnly === true || !areHeadlessPluginHooksEnabled();
                    const selection = message.selection;
                    if (selection !== undefined && (!selection || !['character', 'group'].includes(selection.kind) || typeof selection.id !== 'string' || typeof selection.chatId !== 'string')) throw Error('Invalid conversation selection.');
                    selectedConversation = selection === undefined ? undefined : selection.kind === 'character'
                        ? { characterId: selection.id, chatId: selection.chatId }
                        : { groupId: selection.id, chatId: selection.chatId };
                    const resource = createExtensionResourceReader(api, abort.signal, {
                        selection, allowPersonaSelection: !readOnly,
                        initializeAuthorsNote: async () => { await requestClient('initAuthorsNote', {}); },
                        officeProbe: () => probeOfficeServerPlugin(),
                        officeParse: data => parseOfficeServerPlugin(data),
                        reloadCurrentChat: async () => { await requestClient('reloadCurrentChat', {}); },
                        ...(message.printMessages === true ? { printMessages: async () => { await requestClient('printMessages', {}); } } : {}),
                        ...(message.sendButtons === true ? { setSendButtonsEnabled: (enabled: boolean) => { void requestClient('setSendButtonsEnabled', { enabled }).catch(() => ws.close(1011, 'Client controls unavailable')); } } : {}),
                    });
                    runtime = createExtensionVM({
                        bundle, settings: settings.settings, readOnly, locale: message.locale,
                        generationState: { isSendPress: message.generationState?.isSendPress === true, isGroupGenerating: message.generationState?.isGroupGenerating === true },
                        promptInjectionEnabled: message.promptInjectionEnabled === true,
                        snapshotReferences: message.snapshotReferences === true,
                        onMessage: data => {
                            if (abort.signal.aborted) return;
                            if (data.type === 'resource' || data.type === 'save') {
                                const save = data.type === 'save';
                                const reply = (result: object) => runtime?.send({ type: 'result', id: data.id, ...result });
                                if (!Number.isSafeInteger(data.id) || pendingResources >= 4 || save && (readOnly || pendingSave)) { reply({ error: 'Extension resource operation unavailable.' }); return; }
                                pendingResources++; if (save) pendingSave = true;
                                void (async () => {
                                    try {
                                        const value: any = save
                                            ? await api(`/extensions/${encodeURIComponent(id)}/settings`, { method: 'PATCH', headers: { 'If-Match': revision }, body: JSON.stringify(data.patch) })
                                            : await resource(data.operation, data.args);
                                        if (save) revision = value.revision;
                                        reply({ value });
                                    } catch (error) {
                                        reply({ error: error instanceof Error ? error.message : 'Extension operation failed.' });
                                        // Freeze a failed settings writer; later debounces cannot mask a conflict.
                                        if (save) send({ type: 'fatal', message: 'Extension settings save failed. Inspect the draft and reload before saving again.' });
                                        if (save) { runtime?.close(); abort.abort(); }
                                    } finally { pendingResources--; if (save) pendingSave = false; }
                                })();
                                return;
                            }
                            if (data.type === 'ready') {
                                clearTimeout(startup);
                                stopStatus = observeExtensionProviderStatus(resource, value => runtime?.send({ type: 'provider-status', value }), abort.signal);
                            }
                            if (['dom', 'browser', 'ready', 'dirty', 'diagnostic', 'prompt-snapshot', 'fatal'].includes(data.type)) send(data);
                            if (data.type === 'fatal') ws.close(1011, 'Extension runtime stopped');
                        },
                    });
                    return;
                }
                if (!runtime || !isNextExtensionBrowserIpcSequence(lastSeq, message.seq)) { ws.close(1008, 'Invalid extension sequence'); return; }
                lastSeq = message.seq;
                if (message.type === 'browser-result') {
                    if (!runtime.browserReply(message.id, { ok: message.ok === true, value: message.value, error: message.error, snapshotKey: message.snapshotKey })) ws.close(1008, 'Invalid browser reply');
                } else if (message.type === 'operation-receipt') {
                    if (typeof message.operationId !== 'string') { ws.close(1008, 'Invalid client reply'); return; }
                    const pending = clientRequests.get(message.operationId);
                    if (!pending) { ws.close(1008, 'Invalid client reply'); return; }
                    clientRequests.delete(message.operationId); clearTimeout(pending.timer);
                    const receipt = parseExtensionBrowserIpcReceipt(message, pending.request);
                    if (receipt.status === 'applied') pending.resolve(receipt.observation ?? null);
                    else pending.reject(Error(receipt.error ?? `Client operation ended with ${receipt.status}. Inspect state before retrying.`));
                } else if (message.type === 'event' || message.type === 'resize') {
                    runtime.send(message);
                } else if (message.type === 'generation-state') {
                    runtime.send({ type: 'generation-state', value: { isSendPress: message.value?.isSendPress === true, isGroupGenerating: message.value?.isGroupGenerating === true } });
                } else if (message.type === 'collect-prompts' && Number.isSafeInteger(message.id)) {
                    runtime.send({ type: 'collect-prompts', id: message.id });
                } else ws.close(1008, 'Unsupported extension message');
            } catch { send({ type: 'fatal', message: 'Extension session failed. Inspect server state before retrying a write.' }); ws.close(1011, 'Extension session failed'); }
        });
        ws.on('error', () => ws.close());
        ws.on('close', () => {
            clearTimeout(startup); clearTimeout(authTimer); abort.abort(); stopStatus?.(); runtime?.close();
            releaseLegacy?.();
            for (const pending of clientRequests.values()) { clearTimeout(pending.timer); pending.reject(Error('Extension client disconnected.')); }
            clientRequests.clear();
        });
    });
    return wss;
}
