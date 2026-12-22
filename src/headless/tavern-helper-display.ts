import { createHash, randomUUID } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { ApiError } from './contract.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeTagImportDecision, NativeTagImportPreview } from './slash-tag-import.js';
import type { SourceTextAttachment } from './source-text-attachments.js';
import { dispatchNativeDisplayCommand, isNativeDisplaySurfaceCurrent, nativeSwipeVisibility, readNativeDisplaySurfaceStatus, type NativeDisplayButtonsOptions, type NativeDisplayCommand, type NativeDisplayDialogOptions, type NativeDisplayInputOptions, type NativeDisplayNodeHandle, type NativeDisplaySelection, type NativeDisplaySendResult, type NativeDisplayStatus, type NativeDisplaySurfaceHandle } from './tavern-helper-display-transport.js';

export type NativeDisplayApi = {
    getSurface(): NativeDisplayStatus;
    query(surface: unknown, messageId?: unknown): Promise<{ index: number; messageId: number; handle: NativeDisplayNodeHandle }[]>;
    readText(node: unknown): Promise<string>;
    writeText(node: unknown, text: unknown): Promise<void>;
    copyText(surface: unknown, text: string): Promise<void>;
    readClipboard(surface: unknown): Promise<string | null>;
    readInput(surface: unknown): Promise<string>;
    takeSourceInput(surface: unknown): Promise<{ input: string; files?: SourceTextAttachment[] }>;
    togglePanels(surface: unknown): Promise<void>;
    showChatManager(surface: unknown): Promise<void>;
    renderPromptManager(surface: unknown): Promise<void>;
    previewPromptManager(surface: unknown): Promise<void>;
    addOneMessage(surface: unknown, message: NonNullable<NativeDisplayCommand['message']>): Promise<boolean>;
    reloadWorldInfoEditor(surface: unknown, editor: NonNullable<NativeDisplayCommand['editor']>): Promise<boolean>;
    setReasoningVisibility(surface: unknown, reasoning: NonNullable<NativeDisplayCommand['reasoning']>): Promise<boolean>;
    showEmptyGroup(surface: unknown): Promise<void>;
    writeInput(surface: unknown, text: string, focus?: boolean): Promise<void>;
    sendInput(surface: unknown, text: string): Promise<NativeDisplaySendResult>;
    setSendButtonsEnabled(surface: unknown, enabled: boolean, generationId?: string): Promise<void>;
    showPopup(surface: unknown, text: string, format?: 'text' | 'markdown'): Promise<void>;
    showToast(surface: unknown, text: string, format?: 'text' | 'markdown', title?: string, severity?: NativeDisplayCommand['severity'], details?: NativeDisplayCommand['details'], persistent?: boolean): Promise<void>;
    showDialog(surface: unknown, text: string, dialog: NativeDisplayDialogOptions): Promise<0 | 1 | null>;
    showButtons(surface: unknown, text: string, buttons: NativeDisplayButtonsOptions): Promise<number[] | null>;
    showIconPicker(surface: unknown): Promise<string | null>;
    showInput(surface: unknown, text: string, input: NativeDisplayInputOptions): Promise<string | null>;
    showTagImport(surface: unknown, preview: NativeTagImportPreview): Promise<NativeTagImportDecision | null>;
    showCharacter(surface: unknown, characterId: string): Promise<void>;
    refresh(surface: unknown): Promise<NativeDisplaySurfaceHandle>;
    revealMessage(surface: unknown, messageId: number, history?: 'keep' | 'top'): Promise<NativeDisplaySurfaceHandle>;
};

function handle(value: unknown, node: boolean): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) throw new ApiError(400, 'validation', 'A native display handle is required.');
    const fields = Object.getOwnPropertyDescriptors(value);
    const allowed = node ? ['surfaceId', 'epoch', 'nodeId'] : ['surfaceId', 'epoch'];
    if (Reflect.ownKeys(fields).length !== allowed.length || Reflect.ownKeys(fields).some(key => typeof key !== 'string' || !allowed.includes(key))) throw new ApiError(400, 'validation', 'Invalid display handle fields.');
    const result: Record<string, string> = {};
    for (const key of allowed) {
        const descriptor = fields[key];
        if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') throw new ApiError(400, 'validation', 'Display handles must contain only string data properties.');
        result[key] = descriptor.value;
    }
    return result;
}

export function createNativeDisplayApi(host: NativeHelperHost) {
    const abort = new AbortController();
    const controlId = randomUUID();
    const selected = (): NativeDisplaySelection => {
        host.assertActive();
        if (abort.signal.aborted) throw new ApiError(409, 'conflict', 'The native display script owner was disposed.');
        const selection = host.selection();
        if (!selection.chatId || Boolean(selection.characterId) === Boolean(selection.groupId)) throw new ApiError(409, 'conflict', 'Select a conversation before using native display capabilities.');
        return selection.groupId ? { kind: 'group', id: selection.groupId, chatId: selection.chatId } : { kind: 'character', id: selection.characterId!, chatId: selection.chatId };
    };
    const invoke = async (value: unknown, action: NativeDisplayCommand['action'], extra: Record<string, unknown> = {}, signal?: AbortSignal, loader?: Parameters<typeof dispatchNativeDisplayCommand>[4], echo?: Parameters<typeof dispatchNativeDisplayCommand>[5]) => {
        const selection = selected();
        const account = host.session();
        const key = JSON.stringify([account.handle, account.directories.root, selection]);
        const lifetime = loader ? signal : undefined;
        const guard = () => {
            lifetime?.throwIfAborted();
            const current = host.session();
            if (JSON.stringify([current.handle, current.directories.root, selected()]) !== key) throw new ApiError(409, 'conflict', 'The native display account or conversation changed.');
        };
        const result = await dispatchNativeDisplayCommand(account, { requestId: randomUUID(), selection, ...handle(value, action === 'readText' || action === 'writeText'), action, ...extra }, guard, signal ? AbortSignal.any([abort.signal, signal]) : abort.signal, loader, echo);
        guard();
        return result;
    };
    const nativeDisplay: NativeDisplayApi = {
        getSurface() {
            host.assertActive();
            if (abort.signal.aborted) throw new ApiError(409, 'conflict', 'The native display script owner was disposed.');
            const selection = host.selection();
            const status = readNativeDisplaySurfaceStatus(host.session());
            if (!status.connected || Boolean(selection.characterId) === Boolean(selection.groupId) || status.selection.kind !== (selection.groupId ? 'group' : 'character') || status.selection.id !== (selection.groupId ?? selection.characterId) || status.selection.chatId !== selection.chatId) return { connected: false as const };
            return status;
        },
        async query(surface: unknown, messageId?: unknown) {
            const response = await invoke(surface, 'query', messageId === undefined ? {} : { messageId });
            if (!('nodes' in response.result)) throw new Error('Invalid native display query result.');
            return response.result.nodes.map(node => ({ index: node.index, messageId: node.messageId, handle: { surfaceId: response.surfaceId, epoch: response.view.epoch, nodeId: node.nodeId } }));
        },
        async readText(node: unknown) {
            const response = await invoke(node, 'readText');
            if (!('text' in response.result)) throw new Error('Invalid native display read result.');
            return response.result.text;
        },
        async writeText(node: unknown, text: unknown) { await invoke(node, 'writeText', { text }); },
        async copyText(surface: unknown, text: string): Promise<void> { await invoke(surface, 'copyText', { text }); },
        async readClipboard(surface: unknown): Promise<string | null> {
            const response = await invoke(surface, 'readClipboard');
            if (!('read' in response.result)) throw new Error('Invalid native clipboard read result.');
            return response.result.read ? response.result.text : null;
        },
        async readInput(surface: unknown): Promise<string> {
            const response = await invoke(surface, 'readInput');
            if (!('text' in response.result)) throw new Error('Invalid native composer read result.');
            return response.result.text;
        },
        async takeSourceInput(surface: unknown) {
            const response = await invoke(surface, 'takeSourceInput');
            if (!('input' in response.result)) throw new Error('Invalid native source input result.');
            return response.result;
        },
        async togglePanels(surface: unknown): Promise<void> { await invoke(surface, 'togglePanels'); },
        async showChatManager(surface: unknown): Promise<void> { await invoke(surface, 'showChatManager'); },
        async renderPromptManager(surface: unknown): Promise<void> { await invoke(surface, 'renderPromptManager'); },
        async previewPromptManager(surface: unknown): Promise<void> { await invoke(surface, 'previewPromptManager'); },
        async addOneMessage(surface, message) {
            const { result } = await invoke(surface, 'addOneMessage', { message });
            if (!('matched' in result)) throw Error('Invalid displayed message result.');
            return result.matched;
        },
        async reloadWorldInfoEditor(surface, editor) {
            const { result } = await invoke(surface, 'reloadWorldInfoEditor', { editor });
            if (!('matched' in result)) throw Error('Invalid World Info editor result.');
            return result.matched;
        },
        async setReasoningVisibility(surface, reasoning) {
            const { result } = await invoke(surface, 'setReasoningVisibility', { reasoning });
            if (!('matched' in result)) throw Error('Invalid reasoning visibility result.');
            return result.matched;
        },
        async showEmptyGroup(surface: unknown): Promise<void> { await invoke(surface, 'showEmptyGroup'); },
        async writeInput(surface: unknown, text: string, focus?: boolean): Promise<void> { await invoke(surface, 'writeInput', { text, ...(focus === undefined ? {} : { focus }) }); },
        async sendInput(surface: unknown, text: string): Promise<NativeDisplaySendResult> {
            const response = await invoke(surface, 'sendInput', { text });
            if (!('sent' in response.result)) throw new Error('Invalid native composer send result.');
            return response.result;
        },
        async setSendButtonsEnabled(surface, enabled, generationId) { await invoke(surface, 'setSendButtonsEnabled', { enabled, controlId, ...(generationId === undefined ? {} : { generationId }) }); },
        async showPopup(surface: unknown, text: string, format: 'text' | 'markdown' = 'text'): Promise<void> { await invoke(surface, 'showPopup', { text, format }); },
        async showToast(surface: unknown, text: string, format: 'text' | 'markdown' = 'text', title?: string, severity?: NativeDisplayCommand['severity'], details?: NativeDisplayCommand['details'], persistent?: boolean): Promise<void> { await invoke(surface, 'showToast', { text, format, ...(title === undefined ? {} : { title }), ...(severity === undefined ? {} : { severity }), ...(details === undefined ? {} : { details }), ...(persistent === undefined ? {} : { persistent }) }); },
        async showDialog(surface: unknown, text: string, dialog: NativeDisplayDialogOptions): Promise<0 | 1 | null> {
            const response = await invoke(surface, 'showDialog', { text, dialog });
            if (!('choice' in response.result)) throw new Error('Invalid native dialog result.');
            return response.result.choice;
        },
        async showButtons(surface: unknown, text: string, buttons: NativeDisplayButtonsOptions): Promise<number[] | null> {
            const response = await invoke(surface, 'showButtons', { text, buttons });
            if (!('selection' in response.result)) throw new Error('Invalid native buttons result.');
            return response.result.selection;
        },
        async showIconPicker(surface: unknown): Promise<string | null> {
            const response = await invoke(surface, 'showIconPicker');
            if (!('value' in response.result)) throw new Error('Invalid native icon picker result.');
            return response.result.value;
        },
        async showInput(surface: unknown, text: string, input: NativeDisplayInputOptions): Promise<string | null> {
            const response = await invoke(surface, 'showInput', { text, input });
            if (!('value' in response.result)) throw new Error('Invalid native input result.');
            return response.result.value;
        },
        async showTagImport(surface: unknown, preview: NativeTagImportPreview): Promise<NativeTagImportDecision | null> {
            const response = await invoke(surface, 'showTagImport', { tagImport: preview });
            if (!('tagImport' in response.result)) throw new Error('Invalid native tag import result.');
            return response.result.tagImport;
        },
        async showCharacter(surface: unknown, characterId: string): Promise<void> { await invoke(surface, 'showCharacter', { characterId }); },
        async refresh(surface: unknown) {
            const response = await invoke(surface, 'refresh');
            return { surfaceId: response.surfaceId, epoch: response.view.epoch };
        },
        async revealMessage(surface: unknown, messageId: number, history?: 'keep' | 'top') {
            const response = await invoke(surface, 'revealMessage', { messageId, ...(history === undefined ? {} : { history }) });
            return { surfaceId: response.surfaceId, epoch: response.view.epoch };
        },
    };
    const isCurrent = (surface: NativeDisplaySurfaceHandle) => isNativeDisplaySurfaceCurrent(host.session(), selected(), surface);
    // Private receipt, never part of the script-visible display API.
    const refreshChatView = (expected?: { raw: string } | { revision: string }, surfaceId?: string) => {
        const status = nativeDisplay.getSurface();
        if (surfaceId && (!status.connected || status.handle.surfaceId !== surfaceId)) throw new ApiError(409, 'unknown', 'The message was saved but its display was replaced. Inspect the chat; do not replay the command.');
        if (!status.connected) return;
        const revision = expected && ('revision' in expected ? expected.revision : createHash('sha256').update(expected.raw).digest('hex'));
        return nativeDisplay.refresh(status.handle).then(handle => {
            const assertCurrent = () => {
                if (!isCurrent(handle)) throw new ApiError(409, 'conflict', 'The confirmed message view changed. Events will not be replayed.');
            };
            assertCurrent();
            const current = nativeDisplay.getSurface();
            if (!current.connected || (revision && current.view.revision !== revision)) throw new ApiError(409, 'conflict', 'The displayed transcript differs from the requested revision. Inspect the chat before making another edit.');
            return { revision: current.view.revision, nodes: current.view.nodes, assertCurrent };
        });
    };
    const present = async (surface: NativeDisplaySurfaceHandle, action: 'refresh' | 'revealMessage', options: Pick<NativeDisplayCommand, 'messageId' | 'print' | 'scroll'>) => {
        const response = await invoke(surface, action, options);
        if (!isCurrent({ surfaceId: response.surfaceId, epoch: response.view.epoch })) throw new ApiError(409, 'conflict', 'The confirmed chat view changed.');
        return response.view.revision;
    };
    // Context calls share the script's control ID, not a short-lived Slash display adapter.
    const setSendControls = async (surface: NativeDisplaySurfaceHandle, enabled: boolean, signal?: AbortSignal) => {
        await invoke(surface, 'setSendButtonsEnabled', { enabled, controlId }, signal);
    };
    const swipesHidden = () => nativeSwipeVisibility(host.session(), selected()) !== 'visible';
    const setSwipeControls = async (surface: NativeDisplaySurfaceHandle, mode: 'show' | 'hide' | 'refresh', hideCounters: boolean, signal?: AbortSignal) => {
        const visibility = mode === 'refresh' ? nativeSwipeVisibility(host.session(), selected(), controlId)
            : mode === 'show' ? 'visible' : hideCounters ? 'hidden' : 'counter';
        await invoke(surface, 'setSwipeButtonsEnabled', {
            controlId, enabled: visibility === 'visible', ...(visibility === 'hidden' ? { hideCounters: true } : {}),
        }, signal);
    };
    const showLoader = async (surface: NativeDisplaySurfaceHandle, text: string, title: string, options: NonNullable<NativeDisplayCommand['loader']>, signal: AbortSignal, stop: () => void) => {
        await invoke(surface, 'showToast', { format: 'text', text, title, persistent: true }, signal, { options, stop });
    };
    const showEcho = async (surface: NativeDisplaySurfaceHandle, text: string, title: string | undefined, severity: NativeDisplayCommand['severity'], echo: NonNullable<NativeDisplayCommand['echo']>, click?: NonNullable<Parameters<typeof dispatchNativeDisplayCommand>[5]>['click']) => {
        await invoke(surface, 'showToast', { text, format: 'text', ...(title === undefined ? {} : { title }), severity }, undefined, undefined, { options: echo, click });
    };
    return { api: { nativeDisplay }, dispose: () => abort.abort(), isCurrent, refreshChatView, present, setSendControls, setSwipeControls, swipesHidden, showLoader, showEcho };
}
