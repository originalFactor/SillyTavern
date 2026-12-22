import type { installBrowserPromptInjection } from './tavern-helper-browser-prompts-bootstrap.js';
import type { installBrowserWorldInfo } from './tavern-helper-browser-world-info-bootstrap.js';
import type { SourceOrdinaryTranscriptPublication, SourceStreamCallback, SourceStreamResult } from './source-stream-types.js';
import type { RegisteredFunctionTool } from './tavern-helper-function-tools.js';

type SourceStreamExtra = Record<string, unknown> & {
    reasoning?: string; reasoning_duration?: number | null; reasoning_type?: SourceStreamResult['reasoningType'];
    token_count?: number; time_to_first_token?: number | null;
};
type SourceStreamSwipeInfo = { send_date?: string; gen_started?: Date | string; gen_finished?: Date | string; extra: SourceStreamExtra };
type SourceStreamMessage = {
    name: string; mes: string; is_system?: boolean; is_user?: boolean; send_date?: string;
    gen_started?: Date | string; gen_finished?: Date | string; extra?: SourceStreamExtra;
    swipes: string[]; swipe_info: SourceStreamSwipeInfo[]; swipe_id: number;
};

type SourceReasoningHandler = {
    reasoning: string; type: SourceStreamResult['reasoningType'] | null;
    initContinue(prefix: Extract<SourceStreamCallback, { phase: 'start' }>['promptReasoning']): void;
    updateReasoning(id: number, value: string): boolean;
    process(id: number, changed: boolean, prefix: Extract<SourceStreamCallback, { phase: 'start' }>['promptReasoning']): Promise<void>;
    updateDom(id: number): void;
    finish(id: number): Promise<void>;
    getDuration(): number | null;
};

type BrowserTextAttachment = { url: string; size: number; name: string; created: number };

type BrowserGenerationHost = {
    applyPromptMessages?(layout: unknown, chat: unknown[]): void;
    request(operation: string, args: object): Promise<unknown>;
    beforeAdmission?(): Promise<unknown>;
    collectExtensionPrompts?(signal: AbortSignal): Promise<unknown>;
    readIgnoredMessages?(): number[];
    eventSource: {
        emit(event: string, ...args: unknown[]): Promise<unknown>;
        on?(event: string, listener: (...args: unknown[]) => void): unknown;
        removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
    };
    diagnostic(error: unknown): unknown;
    enabled: boolean;
    proxyPresetNames?: readonly string[];
    onActiveChange?(active: boolean): void;
    onGroupActiveChange?(active: boolean): void;
    getEphemeralStoppingStrings?(): string[];
    flushEphemeralStoppingStrings?(): void;
    worldInfo?: ReturnType<typeof installBrowserWorldInfo>;
    functionTools?: { snapshot(lifecycle?: { assertActive(): void }): Promise<RegisteredFunctionTool[]> };
    toolUi?: {
        begin(message: string, signal: AbortSignal): () => void;
        errors(errors: { name: string; message: string }[]): void;
    };
    source?: {
        getMainApi(): unknown;
        hasBackendConnection(): boolean;
        processCommands?(signal: AbortSignal): Promise<boolean>;
        takeInput?(type: 'normal' | 'continue', automaticTrigger: boolean, signal: AbortSignal): string | { input: string; files: BrowserTextAttachment[] } | Promise<string | { input: string; files: BrowserTextAttachment[] }>;
        commitInput?(signal: AbortSignal): void;
        peekInput?(): string;
        writeImpersonateInput?(text: string): void | Promise<void>;
        shouldAutoContinue?(messageChunk: string): Promise<boolean>;
        createRawPrompt(prompt: unknown, api: unknown, instructOverride: unknown, quietToLoud: unknown, systemPrompt: unknown, prefill: unknown): unknown[];
        getStoppingStrings(isContinue?: boolean, isImpersonate?: boolean): string[];
        cleanUpMessage(options: { getMessage: string; isImpersonate: boolean; isContinue: boolean; displayIncompleteSentences: boolean; stoppingStrings?: string[]; includeUserPromptBias?: false; trimNames?: boolean; trimWrongNames?: boolean }): string;
        processReasoning(reasoning: string): string;
        trimToEndSentence(text: string): string;
        removeReasoningFromString(text: string): string;
        withCallback(identity: { invocationId: string; callbackId: string }, run: () => Promise<void>, refresh: boolean, signal: AbortSignal): Promise<void>;
        flush(): Promise<unknown>;
        prepareGroupUserInput?(signal: AbortSignal): Promise<{ input: string; text: string; messageBias: string; sendDate: string; tokenCount?: number; files?: BrowserTextAttachment[] }>;
        showEmptyGroupMessage?(options: { trimToSentence: boolean; removeReasoning: boolean }): string | undefined;
        publishGroupUserMessage?(value: { messageIndex: number; message: Record<string, unknown>; metadata: Record<string, unknown> }, checkpoint: () => Promise<void>, signal: AbortSignal): Promise<void>;
        publishOrdinaryTranscript?(owner: string, value: SourceOrdinaryTranscriptPublication, checkpoint: () => Promise<void>): Promise<void>;
        setGroupCharacter?(index: number | undefined, blankName?: boolean): void;
        deactivateSendButtons(): void | Promise<void>;
        activateSendButtons(generationEnded?: boolean): void | Promise<void>;
        setGenerationProgress?(progress: number): void;
        flushWorldInfoInjections?(): void;
        resetAbortController(): AbortSignal;
        stream?: {
            begin(owner: string, value: { from: number; messages: Extract<SourceStreamCallback, { phase: 'start' }>['messages'] }): number;
            end(owner: string): void;
            getMessage(id: number): SourceStreamMessage;
            createReasoningHandler(started: Date): SourceReasoningHandler;
            withSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T>;
            settings(): Promise<{ fps: unknown; fadeIn: boolean; countTokens: boolean }>;
            format(text: string, message: SourceStreamMessage, id: number): string;
            render(id: number, html: string, fadeIn: boolean): void;
            timer(id: number, started: Date, finished: Date, tokens: number, duration: number | null, firstToken: number | null): void;
            countTokens(text: string): Promise<number>;
            finishCodeBlocks(id: number): void;
            parseSwipes(swipes: string[], info: SourceStreamSwipeInfo[], duration: number | null): void;
            hideSwipes(id: number): void;
            finishSwipes(id: number): void;
            scroll(): void;
        };
    };
};

/** Serialized into the source browser realm; all authority stays in the host's private request closure. */
export function installBrowserGeneration(w: Pick<Window, 'crypto' | 'addEventListener'> & { TavernHelper?: unknown }, host: BrowserGenerationHost, installPrompts: typeof installBrowserPromptInjection) {
    const names = host.proxyPresetNames;
    if ((host.enabled && names === undefined) || (names !== undefined && (!Array.isArray(names) || names.length > 128 || names.some(name => typeof name !== 'string' || name.length === 0 || name.length > 200 || name.trim() !== name || /[\u0000-\u001f\u007f]/.test(name)) || new Set(names).size !== names.length))) throw new TypeError('Invalid managed browser proxy preset name snapshot.');
    const proxyPresetNames = names?.slice() ?? [];
    type Invocation = {
        invocationId: string; method: 'generate' | 'generateRaw' | 'sourceRawData' | 'sourceRaw' | 'sourceQuiet' | 'sourceOrdinary'; config: unknown;
        captureReply?: (message: Record<string, unknown>) => void;
        original: Record<string, unknown>; sourceId: string; stopped: boolean; stoppedNotified: boolean;
        filters: Map<string, Function>; filterIds: WeakMap<Function, string>;
        functionTools?: Map<string, RegisteredFunctionTool>;
        sourceToolDepth?: number;
        sourceRoundDepth?: number;
        sourceToolRoundPending?: boolean;
        sourceToolCatalog?: unknown;
        stopBound?: boolean;
        dispatched?: boolean;
        ignoredMessages?: number[];
        sourceMessages?: unknown[]; abortSource?: () => void; sourceQuietUnblocked?: boolean;
        sourceMainApi?: string;
        sourceGenerationEnded?: boolean;
        sourceGroupWrapperActive?: boolean;
        sourceGroupWrapperSeen?: boolean;
        helperMessages?: unknown[];
        sourceSignal?: AbortSignal; abortQuiet?: () => void; sourceSignalLocked?: boolean;
        groupCharacterIndex?: number;
        callbacks: Set<string>; reject: (error: Error) => void;
        callbackController: AbortController;
        macroEpoch?: number;
        callbackPending?: { id: unknown }; callbackFailure?: { error: unknown };
        timer?: ReturnType<typeof setTimeout>; wake?: () => void;
        stream?: {
            start: Extract<SourceStreamCallback, { phase: 'start' }>; id: number;
            handler: SourceReasoningHandler; stoppingStrings: string[];
            interval: number; lastAction: number; firstToken: number | null; finished: boolean; intermediate?: true;
            settings: { fps: unknown; fadeIn: boolean; countTokens: boolean };
            swipes: string[];
        };
    };
    const isSourceQuiet = (invocation: Invocation) => invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary'
        && (invocation.config as Record<string, unknown>).type === 'quiet' && (invocation.config as Record<string, unknown>).dryRun === false;
    const sourceOrdinaryType = (invocation: Invocation) => invocation.sourceRoundDepth === undefined ? (invocation.config as Record<string, unknown>).type ?? 'normal' : 'normal';
    const active = new Map<string, Invocation>();
    const sourceActive = new Map<string, Invocation>();
    const stopBound = new Set<Invocation>();
    const sourceGroups = new Set<Invocation>();
    let sourceQuietControlsTransition: Promise<void> = Promise.resolve();
    const sourceQuietControls = new Set<Invocation>();
    const releaseSourceQuietControls = (invocation: Invocation) => {
        if (!sourceQuietControls.delete(invocation) || sourceQuietControls.size !== 0) return Promise.resolve();
        const transition = sourceQuietControlsTransition.then(() => host.source!.activateSendButtons(invocation.sourceGenerationEnded === true));
        sourceQuietControlsTransition = transition.then(() => {}, error => { host.diagnostic(error); });
        return transition;
    };
    const acquireSourceQuietControls = async (invocation: Invocation) => {
        if (sourceQuietControls.has(invocation)) return;
        const first = sourceQuietControls.size === 0;
        sourceQuietControls.add(invocation);
        if (!first) return;
        const transition = sourceQuietControlsTransition.then(() => host.source!.deactivateSendButtons());
        sourceQuietControlsTransition = transition.then(() => {}, error => { host.diagnostic(error); });
        try { await transition; }
        catch (error) { void releaseSourceQuietControls(invocation).catch(host.diagnostic); throw error; }
    };
    const setSourceGroupActive = (invocation: Invocation, active: boolean) => {
        if (active) {
            if (!sourceGroups.has(invocation)) {
                sourceGroups.add(invocation);
                if (sourceGroups.size === 1) host.onGroupActiveChange?.(true);
            }
        } else if (sourceGroups.delete(invocation) && sourceGroups.size === 0) host.onGroupActiveChange?.(false);
    };
    let disposed = false;
    let randomBytes: Uint8Array | undefined;
    const uuid = () => {
        if (typeof w.crypto.randomUUID === 'function') return w.crypto.randomUUID();
        // Opaque data documents need not expose secure-context-only randomUUID.
        const bytes = w.crypto.getRandomValues(randomBytes ??= new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
        const hex = '0123456789abcdef';
        let value = '';
        for (let index = 0; index < bytes.length; index++) {
            if (index === 4 || index === 6 || index === 8 || index === 10) value += '-';
            value += hex[bytes[index] >>> 4] + hex[bytes[index] & 15];
        }
        return value;
    };
    const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const errorOf = (error: unknown) => error instanceof Error ? error : new Error(String(error));
    const assertEnabled = () => {
        if (disposed) throw new Error('Managed browser generation realm was disposed. The operation was not replayed.');
        if (!host.enabled) throw new Error('Managed browser generation requires independent generation and account-data approval. Browser network approval does not authorize saved-connection requests.');
    };
    const blobSize = typeof Blob === 'function' ? Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get : undefined;
    const blobType = typeof Blob === 'function' ? Object.getOwnPropertyDescriptor(Blob.prototype, 'type')?.get : undefined;
    const blobArrayBuffer = typeof Blob === 'function' ? Blob.prototype.arrayBuffer : undefined;
    type ImageFile = { value: object; path: string; size: number; type: string };
    const serialize = (value: unknown, invocation?: Invocation, images?: ImageFile[]): unknown => {
        // Only per-request inject filters cross as callback identities. Never stringify arbitrary functions away.
        const seen = new Set<object>();
        const visit = (item: unknown, path: string): unknown => {
            if (typeof item === 'function') {
                if (!invocation || !/^injects\.\d+\.filter$/.test(path)) throw new TypeError('Managed generation cannot serialize functions outside injects[].filter.');
                let id = invocation.filterIds.get(item);
                if (!id) {
                    if (invocation.filters.size >= 256) throw new RangeError('Managed generation exceeds 256 local inject filters.');
                    id = uuid(); invocation.filterIds.set(item, id); invocation.filters.set(id, item);
                }
                return { __nativeGenerationFilter: id };
            }
            if (images && (path === 'image' || /^image\.\d+$/.test(path)) && item !== null && typeof item === 'object' && blobSize && blobType) {
                let size: number | undefined;
                try { size = blobSize.call(item) as number; } catch { /* Not a native Blob/File; ordinary JSON validation follows. */ }
                if (size !== undefined) {
                    const type = blobType.call(item) as string;
                    if (size < 1 || size > 4 * 1024 * 1024 || !/^image\/(?:bmp|gif|jpeg|png|tiff|webp)$/.test(type)) throw new TypeError('Generation image files require a supported raster MIME type and 1 byte to 4 MiB.');
                    images.push({ value: item, path, size, type });
                    return null;
                }
            }
            if (item === undefined || item === null || typeof item === 'string' || typeof item === 'boolean') return item;
            if (typeof item === 'number' && Number.isFinite(item)) return item;
            if (!object(item) && !Array.isArray(item)) throw new TypeError('Managed generation configuration must contain JSON values and per-request inject filters only.');
            const prototype = Object.getPrototypeOf(item);
            if (!Array.isArray(item) && prototype !== null && Object.getPrototypeOf(prototype) !== null) throw new TypeError('Managed generation configuration must contain literal JSON objects.');
            for (const key of Reflect.ownKeys(item)) {
                if (Array.isArray(item) && key === 'length') continue;
                const descriptor = Object.getOwnPropertyDescriptor(item, key);
                if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Managed generation configuration must contain enumerable JSON data only.');
            }
            if (seen.has(item)) throw new TypeError('Managed generation configuration contains a cycle.');
            seen.add(item);
            const result = Array.isArray(item) ? item.map((entry, index) => visit(entry, path ? `${path}.${index}` : String(index))) : Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry, path ? `${path}.${key}` : key)]));
            seen.delete(item);
            return result;
        };
        return visit(value, '');
    };
    const encodeImages = async (config: Record<string, unknown>, images: ImageFile[], invocation: Invocation) => {
        if (Array.isArray(config.image) && config.image.length > 128) throw new RangeError('Generation image arrays may not exceed 128 images.');
        let length = typeof config.image === 'string' ? config.image.length : Array.isArray(config.image)
            ? config.image.reduce((total: number, item: unknown) => total + (typeof item === 'string' ? item.length : 0), 0) : 0;
        for (const image of images) length += 4 * Math.ceil(image.size / 3) + image.type.length + 13;
        if (length > 6 * 1024 * 1024) throw new RangeError('Generation images must fit within 6 MiB of encoded data.');
        for (const image of images) {
            if (disposed || invocation.stopped) return;
            const bytes = new Uint8Array(await blobArrayBuffer!.call(image.value));
            if (disposed || invocation.stopped) return;
            if (bytes.byteLength !== image.size) throw new TypeError('Generation image bytes changed during encoding.');
            const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
            const chunks: string[] = [];
            let chunk = '';
            for (let index = 0; index < bytes.length; index += 3) {
                const a = bytes[index]!, b = bytes[index + 1], c = bytes[index + 2];
                chunk += alphabet[a >> 2]! + alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]!
                    + (b === undefined ? '=' : alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)]!)
                    + (c === undefined ? '=' : alphabet[c & 63]!);
                if (chunk.length >= 16384) { chunks.push(chunk); chunk = ''; }
            }
            if (chunk) chunks.push(chunk);
            const url = `data:${image.type};base64,${chunks.join('')}`;
            if (image.path === 'image') config.image = url;
            else (config.image as unknown[])[Number(image.path.slice(6))] = url;
        }
    };
    const wireArgs = async (args: unknown[], invocation: Invocation, mutable: boolean) => {
        const undefinedIndices: number[] = [];
        const images: ImageFile[] = [];
        const values = args.map((arg, index) => {
            if (arg === undefined) { undefinedIndices.push(index); return null; }
            return mutable && index === 2 ? serialize(arg, invocation, images) : serialize(arg);
        });
        if (mutable && invocation.functionTools) {
            const config = values[2] as Record<string, unknown>;
            if (config.tools !== undefined || config.tool_metadata !== undefined || config.client_tool_execution !== true) throw new TypeError('Registered function tools require unchanged client_tool_execution:true and cannot replace the executor catalog.');
            const admitted = invocation.config as Record<string, unknown>;
            Object.assign(config, { tools: admitted.tools, client_tool_execution: true, tool_metadata: admitted.tool_metadata });
        }
        if (images.length) await encodeImages(values[2] as Record<string, unknown>, images, invocation);
        return { args: values, ...(undefinedIndices.length ? { undefinedIndices } : {}) };
    };
    const sleep = (invocation: Invocation) => new Promise<void>(resolve => {
        const wake = () => {
            clearTimeout(invocation.timer);
            invocation.timer = undefined; invocation.wake = undefined;
            resolve();
        };
        invocation.wake = wake;
        invocation.timer = setTimeout(wake, 50);
    });
    const assertSourceStreamActive = (invocation: Invocation) => {
        assertEnabled();
        if (invocation.stopped || invocation.callbackController.signal.aborted) throw Error('Source stream callback was cancelled.');
    };
    const syncStreamSwipe = (invocation: Invocation, force = false) => {
        const state = invocation.stream!, message = host.source!.stream!.getMessage(state.id);
        if (!Array.isArray(message.swipes)) message.swipes = [message.mes];
        if (!Array.isArray(message.swipe_info)) message.swipe_info = [];
        if (message.swipe_id === undefined) message.swipe_id = 0;
        if (force || state.start.type === 'swipe' || state.start.type === 'continue' || message.swipes.length === 1 && message.swipe_id === 0) {
            message.swipes[message.swipe_id] = message.mes;
            message.swipe_info[message.swipe_id] = { send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: structuredClone(message.extra ?? {}) };
        }
    };
    const renderSourceStream = async (invocation: Invocation, text: string, final: boolean) => {
        assertSourceStreamActive(invocation);
        const state = invocation.stream!, source = host.source!, stream = source.stream!;
        if (state.start.type !== 'continue') state.swipes = state.swipes.map(getMessage => source.cleanUpMessage({ getMessage, isImpersonate: false, isContinue: false, displayIncompleteSentences: true, stoppingStrings: state.stoppingStrings }));
        let processed = source.cleanUpMessage({ getMessage: text, isImpersonate: false, isContinue: state.start.type === 'continue', displayIncompleteSentences: !final, stoppingStrings: state.stoppingStrings });
        if (!final) for (const marker of ['*', '"', '```', '~~~']) {
            let count = 0, offset = 0;
            while ((offset = processed.indexOf(marker, offset)) !== -1) { count++; offset += marker.length; }
            if (count % 2) processed = processed.trimEnd() + (marker.length > 1 ? '\n' : '') + marker;
        }
        assertSourceStreamActive(invocation);
        const message = stream.getMessage(state.id), changed = message.mes !== processed;
        state.handler.updateDom(state.id);
        const now = new Date();
        message.mes = processed;
        message.gen_started = new Date(state.start.timeStarted);
        message.gen_finished = now;
        message.extra ??= {};
        message.extra.time_to_first_token = state.firstToken;
        await state.handler.process(state.id, changed, state.start.promptReasoning);
        assertSourceStreamActive(invocation);
        const tokens = final && state.settings.countTokens ? await stream.countTokens(state.handler.reasoning + message.mes) : 0;
        assertSourceStreamActive(invocation);
        if (tokens) message.extra.token_count = tokens;
        syncStreamSwipe(invocation);
        const html = stream.format(message.mes, message, state.id);
        assertSourceStreamActive(invocation);
        stream.render(state.id, html, state.settings.fadeIn);
        stream.timer(state.id, new Date(state.start.timeStarted), now, tokens, state.handler.getDuration(), state.firstToken);
        stream.scroll();
    };
    const sourceStreamCallback = async (invocation: Invocation, reply: Record<string, unknown>): Promise<SourceStreamResult | undefined> => {
        const source = host.source, stream = source?.stream, config = invocation.config as Record<string, unknown>;
        if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || sourceOrdinaryType(invocation) === 'impersonate' || !stream) throw Error('Source streaming requires the independently approved live-chat source host.');
        assertSourceStreamActive(invocation);
        return stream.withSignal(invocation.callbackController.signal, async () => {
            if (reply.phase === 'start') {
                if (invocation.stream) {
                    if (!invocation.stream.finished || !invocation.sourceGroupWrapperActive && !(invocation.stream.intermediate && invocation.sourceRoundDepth !== undefined)) throw Error('Invalid source stream start callback.');
                    stream.end(invocation.invocationId);
                    invocation.stream = undefined;
                }
                const groupTurn = invocation.method === 'sourceOrdinary' && invocation.sourceGroupWrapperActive === true;
                if ((!groupTurn && reply.type !== sourceOrdinaryType(invocation)) || !['normal', 'regenerate', 'continue', 'swipe'].includes(String(reply.type)) || groupTurn && !['normal', 'continue', 'swipe'].includes(String(reply.type))
                    || !Number.isSafeInteger(reply.from) || (reply.from as number) < 0 || !Array.isArray(reply.messages) || !reply.messages.length
                    || typeof reply.timeStarted !== 'number' || !Number.isFinite(reply.timeStarted) || typeof reply.createdAt !== 'number' || !Number.isFinite(reply.createdAt) || typeof reply.continuationPrefix !== 'string'
                    || !object(reply.promptReasoning) || typeof reply.promptReasoning.prefixReasoning !== 'string' || typeof reply.promptReasoning.prefixReasoningFormatted !== 'string'
                    || typeof reply.promptReasoning.prefixIncomplete !== 'boolean' || reply.promptReasoning.prefixDuration !== null && (typeof reply.promptReasoning.prefixDuration !== 'number' || !Number.isFinite(reply.promptReasoning.prefixDuration))) throw Error('Invalid source stream start callback.');
                const start = reply as unknown as Extract<SourceStreamCallback, { phase: 'start' }>;
                const settings = await stream.settings();
                assertSourceStreamActive(invocation);
                const handler = stream.createReasoningHandler(new Date(start.timeStarted));
                if (start.type === 'continue' && start.promptReasoning.prefixReasoning) handler.initContinue(start.promptReasoning);
                const id = stream.begin(invocation.invocationId, { from: start.from, messages: start.messages });
                const interval = 1000 / Number(settings.fps);
                invocation.stream = { start, id, handler, settings, stoppingStrings: [], interval: Number.isFinite(interval) && interval > 0 ? interval : 1, lastAction: Date.now(), firstToken: null, finished: false, swipes: [] };
                if (start.type === 'continue' && start.promptReasoning.prefixReasoning) {
                    await handler.process(id, false, start.promptReasoning);
                    assertSourceStreamActive(invocation);
                }
                handler.updateDom(id);
                await acquireSourceQuietControls(invocation);
                assertSourceStreamActive(invocation);
                stream.hideSwipes(id); stream.scroll();
                invocation.stream.stoppingStrings = source!.getStoppingStrings(start.type === 'continue');
                invocation.stream.lastAction = Date.now();
                return;
            }
            const state = invocation.stream;
            if (!state || state.finished || typeof reply.text !== 'string' || reply.text.length > 8_388_608 || !Array.isArray(reply.swipes) || reply.swipes.length > 128
                || reply.swipes.some(text => typeof text !== 'string') || reply.swipes.reduce((size, text) => size + text.length, reply.text.length) > 8_388_608) throw Error('Invalid source stream progress callback.');
            state.swipes = reply.swipes.slice() as string[];
            if (reply.phase === 'packet') {
                if (typeof reply.reasoning !== 'string' || reply.reasoning.length > 8_388_608 || typeof reply.receivedAt !== 'number' || !Number.isFinite(reply.receivedAt)) throw Error('Invalid source stream packet callback.');
                if (!state.firstToken) state.firstToken = reply.receivedAt - state.start.createdAt;
                state.handler.updateReasoning(state.id, reply.reasoning);
                await host.eventSource.emit('stream_token_received', reply.text);
                assertSourceStreamActive(invocation);
                if (Date.now() - state.lastAction >= state.interval) {
                    await renderSourceStream(invocation, state.start.continuationPrefix + reply.text, false);
                    assertSourceStreamActive(invocation);
                    state.lastAction = Date.now();
                }
                return;
            }
            if (reply.phase !== 'finish' || reply.intermediate !== undefined && reply.intermediate !== true) throw Error('Invalid source stream phase.');
            await renderSourceStream(invocation, state.start.continuationPrefix + reply.text, true);
            assertSourceStreamActive(invocation);
            stream.finishCodeBlocks(state.id);
            await state.handler.finish(state.id);
            assertSourceStreamActive(invocation);
            const message = stream.getMessage(state.id), extra = structuredClone(message.extra ?? {});
            delete extra.token_count; delete extra.reasoning; delete extra.reasoning_duration;
            const info = state.swipes.map(() => ({ send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: structuredClone(extra) }));
            stream.parseSwipes(state.swipes, info, message.extra?.reasoning_duration ?? null);
            assertSourceStreamActive(invocation);
            message.swipes.push(...state.swipes); message.swipe_info.push(...info);
            syncStreamSwipe(invocation, true);
            if (reply.reasoningSignature !== undefined) {
                if (typeof reply.reasoningSignature !== 'string' || reply.reasoningSignature.length > 8_388_608) throw Error('Invalid source stream reasoning signature.');
                if (reply.reasoningSignature) message.extra!.reasoning_signature = reply.reasoningSignature;
            }
            if (reply.intermediate !== true) await unblockSourceQuiet(invocation);
            assertSourceStreamActive(invocation);
            await host.eventSource.emit('message_received', state.id, state.start.type);
            assertSourceStreamActive(invocation);
            await host.eventSource.emit('character_message_rendered', state.id, state.start.type);
            assertSourceStreamActive(invocation);
            stream.finishSwipes(state.id);
            if (reply.intermediate === true) state.intermediate = true;
            state.finished = true;
            return { text: message.mes, reasoning: message.extra?.reasoning ?? '', reasoningDuration: message.extra?.reasoning_duration ?? null, timeToFirstToken: state.firstToken,
                ...(message.extra?.reasoning_type ? { reasoningType: message.extra.reasoning_type } : {}),
                ...(message.extra?.token_count ? { tokenCount: message.extra.token_count } : {}),
                swipes: state.swipes.map((text, index) => {
                    const alternate = info[index].extra;
                    return { text, extra: {
                        ...(alternate?.reasoning !== undefined ? { reasoning: alternate.reasoning } : {}),
                        ...(alternate?.reasoning_duration !== undefined ? { reasoning_duration: alternate.reasoning_duration } : {}),
                        ...(alternate?.reasoning_type !== undefined ? { reasoning_type: alternate.reasoning_type } : {}),
                    } };
                }) };
        });
    };
    const release = (invocation: Invocation) => {
        invocation.callbackController.abort();
        if (invocation.stream) {
            host.source!.stream!.end(invocation.invocationId);
            invocation.stream = undefined;
        }
        host.worldInfo?.release(invocation.invocationId);
        void releaseSourceQuietControls(invocation).catch(host.diagnostic);
        setSourceGroupActive(invocation, false);
        if (active.delete(invocation.invocationId) && active.size === 0) host.onActiveChange?.(false);
        if (stopBound.delete(invocation) && stopBound.size === 0) host.flushEphemeralStoppingStrings?.();
        sourceActive.delete(invocation.invocationId);
        if (invocation.groupCharacterIndex !== undefined) {
            host.source?.setGroupCharacter?.(undefined);
            invocation.groupCharacterIndex = undefined;
        }
        if (invocation.abortSource) host.eventSource.removeListener!('generation_stopped', invocation.abortSource);
        invocation.abortSource = undefined; invocation.sourceMessages = undefined;
        if (invocation.sourceSignal && invocation.abortQuiet) invocation.sourceSignal.removeEventListener('abort', invocation.abortQuiet);
        invocation.sourceSignal = undefined; invocation.abortQuiet = undefined;
        clearTimeout(invocation.timer); invocation.wake?.(); invocation.wake = undefined;
        invocation.callbackPending = undefined;
        invocation.filters.clear(); invocation.callbacks.clear();
        invocation.functionTools?.clear();
    };
    const cancel = (invocation: Invocation, reason: string, notifyStopped = false) => {
        if (invocation.stopped) return false;
        invocation.stopped = true;
        // Start and cancel carry the identical immutable admission snapshot. Cancel may overtake start.
        if (invocation.dispatched) void host.request('generation.cancel', { invocationId: invocation.invocationId, method: invocation.method, config: invocation.config,
            ...(invocation.ignoredMessages === undefined ? {} : { ignoredMessages: invocation.ignoredMessages }),
        }).catch(host.diagnostic);
        invocation.reject(new Error(reason)); release(invocation);
        if (notifyStopped && !disposed && !invocation.stoppedNotified) {
            invocation.stoppedNotified = true;
            // This source notification is not a receipt that the provider cancelled.
            // Neither a recursive stop nor a suspended listener may gate cancellation.
            void Promise.resolve().then(() => {
                if (!disposed) return host.eventSource.emit('generation_stopped', invocation.sourceId);
            }).catch(host.diagnostic);
        }
        return true;
    };
    const bindQuietSignal = (invocation: Invocation, signal: AbortSignal | null) => {
        if (signal === invocation.sourceSignal) return;
        if (invocation.sourceSignal && invocation.abortQuiet) invocation.sourceSignal.removeEventListener('abort', invocation.abortQuiet);
        if (!signal) { cancel(invocation, 'Cancelled because the source abort controller was cleared. Inspect the retained journal; no request was replayed.'); return; }
        invocation.sourceSignal = signal;
        invocation.abortQuiet = () => { cancel(invocation, 'Cancelled by source abort controller. Inspect the retained journal; no request was replayed.'); };
        signal.addEventListener('abort', invocation.abortQuiet, { once: true });
        if (signal.aborted) invocation.abortQuiet();
    };
    const unblockSourceQuiet = async (invocation: Invocation) => {
        const ordinary = invocation.method === 'sourceOrdinary' && (invocation.config as Record<string, unknown>).dryRun === false;
        if (disposed || invocation.stopped || !(isSourceQuiet(invocation) || ordinary) || invocation.sourceQuietUnblocked) return;
        invocation.sourceQuietUnblocked = true;
        await releaseSourceQuietControls(invocation);
        if (disposed || invocation.stopped) return;
        host.flushEphemeralStoppingStrings?.();
        host.source?.flushWorldInfoInjections?.();
    };
    const executeFunctionToolBatch = async (invocation: Invocation, reply: Record<string, unknown>) => {
        const assertCurrent = () => {
            assertEnabled();
            if (invocation.stopped || invocation.callbackController.signal.aborted) throw new Error('Function tool execution was cancelled. Inspect any admitted attempt before acting again.');
        };
        assertCurrent();
        const batch = reply.batch;
        if (!object(batch) || typeof batch.id !== 'string' || typeof batch.revision !== 'string' || typeof batch.catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(batch.catalogRevision)
            || JSON.stringify(reply.catalog) !== JSON.stringify(invocation.method === 'sourceOrdinary' ? invocation.sourceToolCatalog : (invocation.config as Record<string, unknown>).tools)
            || !Array.isArray(batch.calls) || !batch.calls.length || !invocation.functionTools) throw new Error('Function tool proposal does not match the admitted catalog.');
        const calls = batch.calls.map((call: unknown) => {
            if (!object(call) || typeof call.id !== 'string' || typeof call.name !== 'string' || typeof call.arguments !== 'string') throw new Error('Invalid function tool proposal.');
            const tool = invocation.functionTools!.get(call.name);
            const args: unknown = JSON.parse(call.arguments);
            if (!tool || !object(args)) throw new Error('Function tool proposal requires a registered name and object arguments.');
            return { id: call.id, tool, args, parameters: call.arguments };
        });
        const binding = { invocationId: invocation.invocationId, batchId: batch.id, expectedRevision: batch.revision, executionId: uuid() };
        const ownership = await host.request('generation.toolBatch.claim', { ...binding, catalogRevision: batch.catalogRevision });
        assertCurrent();
        if (!object(ownership) || ownership.batchAuthorized !== true || ownership.idempotent !== false) throw new Error('Function tool batch was not freshly claimed; execution will not be replayed.');
        const errors: { name: string; message: string }[] = [];
        for (const call of calls) {
            const attempt = { ...binding, callId: call.id, attemptId: uuid() };
            const admission = await host.request('generation.toolCall.claim', attempt);
            assertCurrent();
            if (!object(admission) || admission.dispatchAuthorized !== true) throw new Error('Function tool attempt was not freshly authorized; execution will not be replayed.');
            let result: string;
            let displayMessage: string | undefined;
            let isError = false;
            let closeProgress: (() => void) | undefined;
            try {
                try {
                    const message = call.tool.formatMessage ? await call.tool.formatMessage(JSON.parse(call.parameters)) : `Invoking tool: ${call.tool.displayName}`;
                    if (typeof message !== 'string' || new TextEncoder().encode(message).byteLength > 4096) throw new TypeError('Function tool formatMessage must return text within 4096 bytes.');
                    displayMessage = message;
                } catch {
                    displayMessage = `Invoking tool: ${call.tool.definition.function.name}`;
                }
                assertCurrent();
                if (displayMessage && host.toolUi) {
                    const close = host.toolUi.begin(displayMessage, invocation.callbackController.signal);
                    let closed = false;
                    closeProgress = () => {
                        if (closed) return;
                        closed = true;
                        invocation.callbackController.signal.removeEventListener('abort', closeProgress!);
                        close();
                    };
                    invocation.callbackController.signal.addEventListener('abort', closeProgress, { once: true });
                    if (invocation.callbackController.signal.aborted) closeProgress();
                    assertCurrent();
                }
                const output = await call.tool.action(call.args);
                result = typeof output === 'string' ? output : JSON.stringify(output);
                if (typeof result !== 'string' || new TextEncoder().encode(result).byteLength > 1_000_000) throw new TypeError('Function tool action must return JSON or text within 1000000 bytes.');
            } catch (error) {
                result = errorOf(error).message.slice(0, 4096);
                displayMessage = undefined;
                isError = true;
                errors.push({ name: call.tool.definition.function.name, message: result });
            }
            finally { closeProgress?.(); }
            assertCurrent();
            await host.request('generation.toolCall.result', { ...attempt, result, isError, ...(displayMessage === undefined ? {} : { displayMessage }) });
            assertCurrent();
        }
        if (errors.length) {
            try { host.toolUi?.errors(errors); } catch (error) { host.diagnostic(error); }
        }
    };
    const callback = async (invocation: Invocation, reply: Record<string, unknown>) => {
        if (typeof reply.callbackId !== 'string' || reply.callbackId.length === 0 || reply.callbackId.length > 256) throw new Error('Invalid managed generation callback identity.');
        if (invocation.callbacks.has(reply.callbackId)) return;
        if (invocation.callbacks.size >= 16384) throw new RangeError('Managed generation exceeds its local callback limit.');
        invocation.callbacks.add(reply.callbackId);
        let ack: Record<string, unknown> = { ok: true };
        const run = async () => {
            if (disposed || invocation.stopped) return;
            try {
                let value: unknown;
                if (reply.kind === 'sourceToolRound') {
                    if (invocation.method !== 'sourceOrdinary' || (invocation.config as Record<string, unknown>).dryRun !== false || !host.source || sourceOrdinaryType(invocation) === 'impersonate' || !invocation.sourceGroupWrapperActive && sourceOrdinaryType(invocation) === 'continue'
                        || !Number.isSafeInteger(reply.depth) || (reply.depth as number) < 1 || (reply.depth as number) > 5
                        || invocation.sourceToolDepth === undefined || reply.depth !== invocation.sourceToolDepth + 1
                        || reply.depth === invocation.sourceRoundDepth || invocation.sourceToolRoundPending) throw new Error('Invalid live source function tool recursion callback.');
                    invocation.sourceRoundDepth = reply.depth as number;
                    invocation.sourceToolRoundPending = true;
                } else if (reply.kind === 'sourceTools') {
                    const config = invocation.config as Record<string, unknown>;
                    const initialDepth = !invocation.sourceGroupWrapperActive && object(config.options) ? config.options.depth ?? 0 : 0;
                    if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || !host.source || sourceOrdinaryType(invocation) === 'impersonate' || !invocation.sourceGroupWrapperActive && sourceOrdinaryType(invocation) === 'continue'
                        || !Number.isSafeInteger(reply.depth) || (reply.depth as number) < 0 || (reply.depth as number) >= 5
                        || reply.depth !== (invocation.sourceRoundDepth ?? initialDepth)) throw new Error('Invalid live source function tool catalog callback.');
                    assertSourceStreamActive(invocation);
                    const tools = host.functionTools ? await host.functionTools.snapshot({ assertActive: () => assertSourceStreamActive(invocation) }) : [];
                    assertSourceStreamActive(invocation);
                    const catalog = serialize(tools.map(tool => tool.definition));
                    invocation.functionTools = new Map(tools.map(tool => [tool.definition.function.name, tool]));
                    invocation.sourceToolDepth = reply.depth as number;
                    invocation.sourceToolCatalog = catalog;
                    value = { tools: catalog, metadata: Object.fromEntries(tools.map(tool => [tool.definition.function.name, { displayName: tool.displayName, stealth: tool.stealth }])) };
                } else if (reply.kind === 'toolBatch') {
                    await executeFunctionToolBatch(invocation, reply);
                } else if (reply.kind === 'worldInfo' || reply.kind === 'worldInfoReset') {
                    if (!host.worldInfo) throw new Error('The approved browser World Info runtime is unavailable.');
                    const assertActive = () => {
                        assertEnabled();
                        if (invocation.stopped || invocation.callbackController.signal.aborted) throw new Error('World Info generation callback was cancelled.');
                    };
                    assertActive();
                    if (reply.kind === 'worldInfoReset') host.worldInfo.reset(invocation.invocationId);
                    else {
                        if (typeof reply.event !== 'string' || typeof reply.graph !== 'string') throw new Error('Invalid managed World Info callback.');
                        value = await host.worldInfo.handle(invocation.invocationId, reply.event, reply.graph, invocation.callbackController.signal, assertActive);
                    }
                    assertActive();
                } else if (reply.kind === 'lifecycle') {
                    if (invocation.method.startsWith('source')) throw new Error('Source generation cannot bind Helper stop controls.');
                    if (typeof reply.boundToStopButton !== 'boolean' || invocation.stopBound !== undefined) throw new Error('Invalid managed generation stop binding.');
                    invocation.stopBound = reply.boundToStopButton;
                    if (invocation.stopBound) stopBound.add(invocation);
                } else if (reply.kind === 'filter') {
                    if (invocation.method.startsWith('source')) throw new Error('Source generation cannot invoke Helper inject filters.');
                    const filter = typeof reply.filterId === 'string' ? invocation.filters.get(reply.filterId) : undefined;
                    if (!filter) throw new Error('Unknown managed generation inject filter.');
                    value = await filter();
                    if (typeof value !== 'boolean') throw new TypeError('Managed generation inject filter must return a boolean.');
                } else if (reply.kind === 'sourceGroupSelection') {
                    if (invocation.method !== 'sourceOrdinary' || (invocation.config as Record<string, unknown>).dryRun !== true || !host.source?.setGroupCharacter
                        || reply.index !== null && (!Number.isSafeInteger(reply.index) || (reply.index as number) < 0)) throw new Error('Invalid source dry-run group selection.');
                    if (reply.index === null) {
                        await host.source.activateSendButtons();
                        host.flushEphemeralStoppingStrings?.();
                    } else host.source.setGroupCharacter(reply.index as number, true);
                } else if (reply.kind === 'sourceConnection') {
                    const config = invocation.config as Record<string, unknown>;
                    if (!['sourceQuiet', 'sourceOrdinary'].includes(invocation.method) || invocation.method === 'sourceOrdinary' && config.dryRun !== false || !host.source) throw Error('Invalid source connection observation callback.');
                    value = host.source.hasBackendConnection();
                    if (typeof value !== 'boolean') throw TypeError('Source connection observation must return a boolean.');
                } else if (reply.kind === 'sourceControls') {
                    if (!['sourceQuiet', 'sourceOrdinary'].includes(invocation.method) || !host.source) throw new Error('Source controls require source Generate.');
                    await acquireSourceQuietControls(invocation);
                } else if (reply.kind === 'sourceOrdinaryCommands') {
                    const config = invocation.config as Record<string, unknown>;
                    const groupTurn = invocation.sourceGroupWrapperActive === true;
                    if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || !host.source?.processCommands
                        || !groupTurn && config.type !== undefined && !['normal', 'continue', 'impersonate'].includes(String(config.type))) throw new Error('Invalid source ordinary command processing callback.');
                    const assertActive = () => {
                        assertEnabled();
                        if (invocation.stopped || invocation.callbackController.signal.aborted) throw new Error('Source ordinary command processing was cancelled.');
                    };
                    assertActive();
                    value = await host.source.processCommands(invocation.callbackController.signal);
                    assertActive();
                    if (typeof value !== 'boolean') throw new TypeError('Source ordinary command processing must return a boolean.');
                    if (value) {
                        if (!sourceQuietControls.has(invocation)) { await host.source.activateSendButtons(); assertActive(); }
                        host.source.setGenerationProgress?.(0);
                        await unblockSourceQuiet(invocation); assertActive();
                    }
                } else if (reply.kind === 'sourceImpersonateInput') {
                    const config = invocation.config as Record<string, unknown>;
                    if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || sourceOrdinaryType(invocation) !== 'impersonate' || !host.source?.writeImpersonateInput
                        || typeof reply.text !== 'string' || reply.text.length > 8_388_608) throw new Error('Invalid source impersonation input callback.');
                    assertSourceStreamActive(invocation);
                    await host.source.writeImpersonateInput(reply.text);
                    assertSourceStreamActive(invocation);
                } else if (reply.kind === 'sourceOrdinaryInputCommit') {
                    if (invocation.method !== 'sourceOrdinary' || (invocation.config as Record<string, unknown>).dryRun !== false || !host.source) throw Error('Invalid source input commitment callback.');
                    assertSourceStreamActive(invocation);
                    host.source.commitInput?.(invocation.callbackController.signal);
                } else if (reply.kind === 'sourceOrdinaryInput') {
                    const config = invocation.config as Record<string, unknown>;
                    const groupTurn = invocation.sourceGroupWrapperActive === true;
                    if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || !host.source?.takeInput
                        || sourceOrdinaryType(invocation) === 'impersonate' || !['normal', 'continue'].includes(String(reply.type)) || !groupTurn && reply.type !== (config.type ?? 'normal')) throw new Error('Invalid source ordinary input handoff.');
                    const automaticTrigger = !groupTurn && object(config.options) && config.options.automatic_trigger === true;
                    assertSourceStreamActive(invocation);
                    value = await host.source.takeInput(reply.type as 'normal' | 'continue', automaticTrigger, invocation.callbackController.signal);
                    assertSourceStreamActive(invocation);
                } else if (reply.kind === 'sourceGroupInput') {
                    if (invocation.method !== 'sourceOrdinary' || (invocation.config as Record<string, unknown>).dryRun !== false || !host.source?.peekInput || invocation.sourceGroupWrapperSeen) throw new Error('Invalid source ordinary group input callback.');
                    value = host.source.peekInput();
                    if (typeof value !== 'string') throw new Error('Invalid source ordinary group input callback.');
                } else if (reply.kind === 'sourceGroupContinue') {
                    const chunk = reply.messageChunk;
                    if (invocation.method !== 'sourceOrdinary' || (invocation.config as Record<string, unknown>).dryRun !== false || !invocation.sourceGroupWrapperActive || !host.source?.shouldAutoContinue || typeof chunk !== 'string' || chunk.length > 8_388_608) throw new Error('Invalid source ordinary group continuation callback.');
                    assertSourceStreamActive(invocation);
                    value = await host.source.shouldAutoContinue(chunk);
                    assertSourceStreamActive(invocation);
                    if (typeof value !== 'boolean') throw new TypeError('Source ordinary group continuation must return a boolean.');
                } else if (reply.kind === 'sourceInput') {
                    if (!(isSourceQuiet(invocation) || invocation.method === 'sourceOrdinary' && (invocation.config as Record<string, unknown>).dryRun === false) || !host.source?.prepareGroupUserInput) throw new Error('Source empty activation has no private textarea adapter.');
                    setSourceGroupActive(invocation, true);
                    assertSourceStreamActive(invocation);
                    value = await host.source.prepareGroupUserInput(invocation.callbackController.signal);
                    assertSourceStreamActive(invocation);
                } else if (reply.kind === 'sourceUserMessage') {
                    if (!(isSourceQuiet(invocation) || invocation.method === 'sourceOrdinary' && (invocation.config as Record<string, unknown>).dryRun === false) || !host.source?.publishGroupUserMessage || invocation.groupCharacterIndex !== undefined || !sourceGroups.has(invocation)
                        || !Number.isSafeInteger(reply.messageIndex) || (reply.messageIndex as number) < 0 || !object(reply.message) || !object(reply.metadata)
                        || reply.message.is_user !== true || reply.message.is_system !== false || typeof reply.message.name !== 'string' || typeof reply.message.mes !== 'string') throw new Error('Invalid approved source group user-message publication.');
                    await host.source.publishGroupUserMessage({ messageIndex: reply.messageIndex as number, message: reply.message, metadata: reply.metadata }, async () => {
                        if (disposed || invocation.stopped || invocation.callbackController.signal.aborted) throw new Error('Source group rendering was cancelled.');
                        const current = await host.request('generation.poll', { invocationId: invocation.invocationId });
                        if (disposed || invocation.stopped || invocation.callbackController.signal.aborted || !object(current) || current.state !== 'callback' || current.kind !== 'sourceUserMessage' || current.callbackId !== reply.callbackId) throw new Error('Source group rendering no longer owns its native publication callback.');
                    }, invocation.callbackController.signal);
                } else if (reply.kind === 'sourceEmptyGroup') {
                    if (!(isSourceQuiet(invocation) || invocation.method === 'sourceOrdinary' && (invocation.config as Record<string, unknown>).dryRun === false) || !host.source?.showEmptyGroupMessage || invocation.groupCharacterIndex !== undefined) throw new Error('Source empty group has no actual system-message renderer.');
                    const config = invocation.config as { trimToSentence: boolean; removeReasoning: boolean };
                    value = host.source.showEmptyGroupMessage(invocation.method === 'sourceOrdinary' ? { trimToSentence: false, removeReasoning: false }
                        : { trimToSentence: config.trimToSentence, removeReasoning: config.removeReasoning });
                } else if (reply.kind === 'sourceTranscript') {
                    const config = invocation.config as Record<string, unknown>, payload = reply.payload;
                    const state = invocation.stream;
                    if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || !host.source?.publishOrdinaryTranscript || !object(payload)
                        || sourceOrdinaryType(invocation) === 'impersonate' || !['normal', 'regenerate', 'continue', 'swipe'].includes(String(payload.type))
                        || (invocation.sourceGroupWrapperActive ? !['normal', 'continue', 'swipe'].includes(String(payload.type)) : payload.type !== sourceOrdinaryType(invocation))
                        || !Number.isSafeInteger(payload.from) || (payload.from as number) < 0 || !Array.isArray(payload.messages) || !payload.messages.length
                        || payload.messages.length > 10000 || (payload.from as number) + payload.messages.length > 10000 || !object(payload.metadata)
                        || !Number.isSafeInteger(payload.messageIndex) || payload.messageIndex !== (payload.from as number) + payload.messages.length - 1
                        || payload.intermediate !== undefined && payload.intermediate !== true
                        || typeof payload.fromStream !== 'boolean' || payload.fromStream && !state
                        || !payload.fromStream && state && !(payload.intermediate === true && state.intermediate && state.finished)
                        || state && (!state.finished || state.start.type !== payload.type || payload.fromStream && state.id !== payload.messageIndex)) throw Error('Invalid approved source ordinary transcript publication.');
                    await host.source.publishOrdinaryTranscript(invocation.invocationId, payload as SourceOrdinaryTranscriptPublication, async () => {
                        const assertActive = () => {
                            assertEnabled();
                            if (invocation.stopped || invocation.callbackController.signal.aborted || sourceActive.get(invocation.invocationId) !== invocation) throw Error('Source transcript publication was cancelled.');
                        };
                        assertActive();
                        const current = await observe(invocation);
                        assertActive();
                        if (!object(current) || current.state !== 'callback' || current.kind !== 'sourceTranscript' || current.callbackId !== reply.callbackId) throw Error('Source transcript publication no longer owns its native callback.');
                    });
                    // The saved projection is canonical now; terminal release must not restore its old stream draft.
                    invocation.stream = undefined;
                    if (invocation.captureReply && !payload.intermediate) {
                        const message = payload.messages.at(-1);
                        if (!object(message) || message.is_user || message.is_system || typeof message.mes !== 'string') throw Error('Invalid saved /ask reply. Inspect the transcript; do not replay.');
                        invocation.captureReply(message);
                    }
                } else if (reply.kind === 'sourceStream') {
                    if (!object(reply.payload)) throw Error('Invalid source stream callback payload.');
                    value = await sourceStreamCallback(invocation, reply.payload);
                } else if (reply.kind === 'sourceOutput') {
                    if (reply.sourceOrdinary !== undefined && reply.sourceOrdinary !== true) throw new Error('Invalid source ordinary output callback.');
                    if (reply.streamFinal !== undefined && (reply.streamFinal !== true || reply.sourceOrdinary !== true || reply.swipeStream !== undefined || reply.reasoning !== undefined)) throw new Error('Invalid source ordinary output callback.');
                    if (reply.sourceOrdinary === true) {
                        const config = invocation.config as Record<string, unknown>;
                        const outerType = sourceOrdinaryType(invocation);
                        const type = invocation.sourceGroupWrapperActive ? reply.type : outerType;
                        if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || !['normal', 'regenerate', 'continue', 'swipe', 'impersonate'].includes(String(outerType))
                            || reply.type !== type || invocation.sourceGroupWrapperActive && (outerType === 'impersonate' ? type !== 'impersonate' : !['normal', 'continue', 'swipe'].includes(String(type))) || typeof reply.text !== 'string' || !host.source
                            || reply.swipeStream !== undefined && (typeof reply.swipeStream !== 'boolean' || type === 'continue' || reply.reasoning !== undefined)) throw Error('Invalid source ordinary output callback.');
                        const reasoning = reply.reasoning === undefined ? undefined : (() => {
                            if (typeof reply.reasoning !== 'string') throw new Error('Invalid source ordinary reasoning callback.');
                            const processed = host.source!.processReasoning(reply.reasoning);
                            if (typeof processed !== 'string') throw new Error('Invalid source ordinary reasoning result.');
                            return processed;
                        })();
                        const text = host.source.cleanUpMessage({ getMessage: reply.text, isImpersonate: type === 'impersonate', isContinue: type === 'continue', displayIncompleteSentences: reply.swipeStream === true,
                            ...(reply.swipeStream === true || reply.streamFinal === true ? { stoppingStrings: host.source.getStoppingStrings(false, type === 'impersonate') } : {}) });
                        if (typeof text !== 'string') throw new Error('Invalid source ordinary cleanup result.');
                        value = reasoning === undefined ? text : { text, reasoning };
                    } else if (isSourceQuiet(invocation)) {
                        const config = invocation.config as Record<string, unknown>;
                        const direct = invocation.method === 'sourceOrdinary';
                        const options = direct ? config.options as Record<string, unknown> : config;
                        const quietToLoud = options.quietToLoud ?? false;
                        const trimToSentence = direct ? false : config.trimToSentence;
                        const removeReasoning = direct ? false : config.removeReasoning;
                        if (reply.sourceQuiet !== true || typeof reply.text !== 'string' || typeof reply.reasoning !== 'string'
                            || reply.quietToLoud !== (reply.sourceGroup === true || reply.sourceNoActivation === true ? false : quietToLoud) || reply.trimToSentence !== trimToSentence || reply.removeReasoning !== removeReasoning
                            || (reply.schema !== undefined && reply.schema !== true) || Boolean(reply.schema) !== Boolean(options.jsonSchema)) throw new Error('Invalid source quiet output callback.');
                        if (reply.sourceGroup !== undefined && (reply.sourceGroup !== true || invocation.groupCharacterIndex === undefined)) throw new Error('Invalid source group quiet output callback.');
                        let text = reply.text;
                        if (reply.sourceNoActivation !== undefined && (reply.sourceNoActivation !== true || reply.text !== '' || reply.reasoning !== '' || invocation.groupCharacterIndex !== undefined)) throw new Error('Invalid source empty-activation output callback.');
                        if (!reply.schema && !reply.sourceNoActivation) {
                            host.source!.cleanUpMessage({ getMessage: text, isImpersonate: false, isContinue: false, displayIncompleteSentences: false });
                            host.source!.processReasoning(reply.reasoning);
                            text = host.source!.cleanUpMessage({ getMessage: text, isImpersonate: false, isContinue: false, displayIncompleteSentences: !reply.quietToLoud });
                        }
                        if (disposed || invocation.stopped) return;
                        if (!reply.sourceNoActivation) await unblockSourceQuiet(invocation);
                        if (reply.trimToSentence) text = host.source!.trimToEndSentence(text);
                        if (reply.removeReasoning) text = host.source!.removeReasoningFromString(text);
                        if (typeof text !== 'string') throw new Error('Invalid source quiet output.');
                        value = text;
                    } else {
                        if (invocation.method !== 'sourceRaw' || !invocation.sourceMessages || (invocation.config as Record<string, unknown>).jsonSchema || typeof reply.text !== 'string' || typeof reply.trimNames !== 'boolean') throw new Error('Invalid source raw output callback.');
                        value = host.source!.cleanUpMessage({ getMessage: reply.text, isImpersonate: false, isContinue: false,
                            displayIncompleteSentences: true, includeUserPromptBias: false, trimNames: reply.trimNames, trimWrongNames: reply.trimNames });
                        if (typeof value !== 'string' || !value) throw new Error('No message generated');
                    }
                } else if (reply.kind === 'event' && typeof reply.event === 'string' && Array.isArray(reply.args)) {
                    // sendOpenAIRequest receives Generate's signal before it
                    // awaits settings-ready listeners. Later setters cannot
                    // replace that already captured provider signal.
                    if ((invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary') && reply.event === 'chat_completion_settings_ready') invocation.sourceSignalLocked = true;
                    const args = reply.args.slice();
                    if (reply.undefinedIndices !== undefined) {
                        if (!Array.isArray(reply.undefinedIndices)) throw new Error('Invalid managed generation undefined argument indices.');
                        for (const index of reply.undefinedIndices) {
                            if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= args.length) throw new Error('Invalid managed generation undefined argument indices.');
                            args[index] = undefined;
                        }
                    }
                    if ((invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary') && (reply.event.startsWith('js_generation_') || reply.event.startsWith('js_stream_token_'))) throw new Error('Source Generate cannot emit Helper events.');
                    const ordinaryGroup = invocation.method === 'sourceOrdinary' && (invocation.config as Record<string, unknown>).dryRun === false;
                    const sourceToolRound = ordinaryGroup && reply.event === 'generation_started' && invocation.sourceToolRoundPending === true;
                    if (ordinaryGroup && reply.event === 'generation_started') {
                        invocation.sourceGenerationEnded = false;
                        if (invocation.sourceToolRoundPending) {
                            if (args[0] !== 'normal' || args[2] !== false) throw new Error('Invalid source function tool recursion lifecycle.');
                            invocation.sourceToolRoundPending = false;
                            host.worldInfo?.release(invocation.invocationId);
                            invocation.sourceQuietUnblocked = false;
                            invocation.sourceSignalLocked = false;
                            await acquireSourceQuietControls(invocation);
                            if (disposed || invocation.stopped) return;
                        } else if (invocation.sourceGroupWrapperActive) {
                            invocation.sourceRoundDepth = undefined;
                            invocation.sourceToolDepth = undefined;
                            invocation.sourceToolCatalog = undefined;
                            invocation.functionTools = undefined;
                        }
                    }
                    if ((isSourceQuiet(invocation) || ordinaryGroup) && reply.event === 'group_wrapper_started') {
                        invocation.sourceGroupWrapperActive = ordinaryGroup;
                        if (ordinaryGroup) invocation.sourceGroupWrapperSeen = true;
                        setSourceGroupActive(invocation, true);
                    }
                    if ((isSourceQuiet(invocation) || ordinaryGroup) && reply.event === 'group_member_drafted') {
                        if (!Number.isSafeInteger(args[0]) || (args[0] as number) < 0 || !host.source?.setGroupCharacter) throw new Error('Invalid source group drafted character.');
                        setSourceGroupActive(invocation, true);
                        invocation.groupCharacterIndex = args[0] as number;
                        await acquireSourceQuietControls(invocation);
                        if (disposed || invocation.stopped) return;
                        host.source.setGroupCharacter(invocation.groupCharacterIndex);
                    }
                    if ((isSourceQuiet(invocation) || ordinaryGroup) && reply.event === 'group_wrapper_finished') {
                        setSourceGroupActive(invocation, false);
                        host.source?.setGroupCharacter?.(undefined);
                        invocation.groupCharacterIndex = undefined;
                        invocation.sourceGroupWrapperActive = false;
                        await releaseSourceQuietControls(invocation);
                        if (disposed || invocation.stopped) return;
                    }
                    if (ordinaryGroup && invocation.sourceGroupWrapperActive && reply.event === 'generation_started') {
                        host.worldInfo?.release(invocation.invocationId);
                        invocation.sourceQuietUnblocked = false;
                        await acquireSourceQuietControls(invocation);
                        if (disposed || invocation.stopped) return;
                    }
                    if (ordinaryGroup && reply.event === 'generation_ended') invocation.sourceGenerationEnded = true;
                    if (ordinaryGroup && invocation.sourceGroupWrapperActive && reply.event === 'generation_ended') {
                        await unblockSourceQuiet(invocation);
                        if (disposed || invocation.stopped) return;
                    }
                    const requested = reply.event === 'js_generation_requested';
                    const promptReady = reply.event === 'chat_completion_prompt_ready';
                    const helper = invocation.method === 'generate' || invocation.method === 'generateRaw';
                    const finalData = reply.event === 'generate_after_data' && (helper || invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary');
                    const textCompletion = ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'].includes(invocation.sourceMainApi ?? '');
                    const beforeCombine = textCompletion && reply.event === 'generate_before_combine_prompts';
                    const afterCombine = textCompletion && reply.event === 'generate_after_combine_prompts';
                    const finalMesSend = beforeCombine ? (() => {
                        if (!object(args[0]) || !Array.isArray(args[0].finalMesSend)) throw new Error('Invalid source text prompt callback.');
                        return args[0].finalMesSend;
                    })() : undefined;
                    const mutable = requested || promptReady || reply.event === 'chat_completion_settings_ready' || finalData || beforeCombine || afterCombine;
                    if (promptReady && invocation.sourceMessages) {
                        if (!object(args[0])) throw new Error('Invalid source raw prompt callback.');
                        args[0].chat = invocation.sourceMessages;
                    }
                    if (promptReady && reply.promptLayout !== undefined && host.applyPromptMessages) {
                        if (!object(args[0]) || !Array.isArray(args[0].chat)) throw new Error('Invalid packed prompt callback.');
                        host.applyPromptMessages(reply.promptLayout, args[0].chat);
                    }
                    if (helper && finalData && invocation.helperMessages) {
                        if (!object(args[0])) throw new Error('Invalid Helper final prompt callback.');
                        args[0].prompt = invocation.helperMessages;
                    }
                    if (requested) args[2] = invocation.original;
                    if (reply.event !== 'generation_stopped' || !invocation.stoppedNotified) {
                        if (reply.event === 'generation_stopped') invocation.stoppedNotified = true;
                        await host.eventSource.emit(reply.event, ...args);
                    }
                    if (disposed || invocation.stopped) return;
                    if (helper && promptReady && object(args[0]) && Array.isArray(args[0].chat)) invocation.helperMessages = args[0].chat;
                    if ((invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary') && reply.event === 'generation_started' && (!invocation.sourceSignal || sourceToolRound)) {
                        // Recursive Generate resets after started hooks; group
                        // members otherwise inherit the wrapper's captured signal.
                        bindQuietSignal(invocation, host.source!.resetAbortController());
                        if (disposed || invocation.stopped) return;
                    }
                    // Source's combiner captures the pre-event array. Property replacement is observational only.
                    if (beforeCombine) args[0] = { ...args[0] as Record<string, unknown>, finalMesSend };
                    // Completed result events are observational, not a result rewrite channel.
                    value = mutable ? await wireArgs(args, invocation, requested) : undefined;
                } else throw new Error('Invalid managed generation callback.');
                ack = { ok: true, ...(value === undefined ? {} : { value }) };
            } catch (error) {
                ack = { ok: false, error: errorOf(error).message };
            }
            if (disposed || invocation.stopped) return;
            if (host.source && reply.kind !== 'sourceConnection') await host.source.flush();
        };
        try {
            if (host.source && reply.kind !== 'sourceConnection') await host.source.withCallback({ invocationId: invocation.invocationId, callbackId: reply.callbackId }, run, reply.macroEpoch !== invocation.macroEpoch, invocation.callbackController.signal);
            else await run();
            if (!disposed && !invocation.stopped && reply.kind !== 'sourceConnection') invocation.macroEpoch = reply.macroEpoch as number;
        } catch (error) {
            ack = { ok: false, error: errorOf(error).message };
        }
        if (disposed || invocation.stopped) return;
        if (reply.kind === 'worldInfo' && ack.ok === true && typeof ack.value === 'string' && ack.value.length > 262144) {
            const json = ack.value;
            const totalLength = json.length;
            if (totalLength > 33554432) throw new RangeError('Managed World Info callback exceeds its bounded upload transport. It was not replayed.');
            for (let offset = 0; offset < totalLength; offset += 262144) {
                if (disposed || invocation.stopped || invocation.callbackController.signal.aborted) return;
                const nextOffset = Math.min(offset + 262144, totalLength);
                const response = await host.request('generation.ack.chunk', { invocationId: invocation.invocationId, callbackId: reply.callbackId,
                    offset, totalLength, json: json.slice(offset, nextOffset),
                });
                if (disposed || invocation.stopped || invocation.callbackController.signal.aborted) return;
                if (!object(response) || response.nextOffset !== nextOffset) throw new Error('Invalid managed World Info acknowledgement chunk offset. It was not replayed.');
            }
            ack = { ok: true, chunked: true };
        }
        // One acknowledgement attempt only. Lost responses never rerun source listeners or filters.
        const ephemeralStoppingStrings = host.getEphemeralStoppingStrings?.();
        const ignoredMessages = host.readIgnoredMessages?.();
        if (disposed || invocation.stopped || invocation.callbackController.signal.aborted) return;
        await host.request('generation.ack', { invocationId: invocation.invocationId, callbackId: reply.callbackId, ...ack,
            ...(ephemeralStoppingStrings === undefined ? {} : { ephemeralStoppingStrings }),
            ...(ignoredMessages === undefined ? {} : { ignoredMessages }),
        });
    };
    const observe = async (invocation: Invocation) => {
        let reply = await host.request('generation.poll', { invocationId: invocation.invocationId });
        if (!object(reply) || reply.state !== 'chunk') return reply;
        const totalLength = reply.totalLength;
        if (typeof totalLength !== 'number' || !Number.isSafeInteger(totalLength) || totalLength <= 32768 || totalLength > 64 * 1024 * 1024) throw new RangeError('Managed generation chunk response exceeds its bounded transport. Inspect the retained journal; do not replay.');
        const pieces: string[] = [];
        let offset = 0;
        while (!disposed && !invocation.stopped) {
            if (!object(reply) || reply.state !== 'chunk' || reply.totalLength !== totalLength || reply.offset !== offset || typeof reply.json !== 'string' || reply.json.length === 0 || reply.json.length > 262144 || offset + reply.json.length > totalLength) throw new Error('Invalid managed generation response chunk. Inspect its retained journal; do not replay.');
            pieces.push(reply.json);
            offset += reply.json.length;
            if (reply.nextOffset === null) {
                if (offset !== totalLength) throw new Error('Incomplete managed generation response. It was not replayed.');
                return JSON.parse(pieces.join('')) as unknown;
            }
            if (reply.nextOffset !== offset || offset >= totalLength) throw new Error('Invalid managed generation response chunk offset. It was not replayed.');
            reply = await host.request('generation.poll', { invocationId: invocation.invocationId, offset });
        }
        return undefined;
    };
    const checkCallbackFailure = (invocation: Invocation) => {
        // The detached callback may write this cell across either await below.
        if (invocation.callbackFailure) throw invocation.callbackFailure.error;
    };
    const sourceOrdinaryTerminalResult = (invocation: Invocation, reply: Record<string, unknown>) => {
        if (reply.sourceOrdinaryUndefined !== undefined) {
            const config = invocation.config as Record<string, unknown>;
            if (reply.sourceOrdinaryUndefined !== true || invocation.method !== 'sourceOrdinary' || config.dryRun !== false
                || reply.result !== undefined || reply.sourceOrdinary !== undefined || !object(reply.observation) || reply.observation.status !== 'done') throw new Error('Invalid source ordinary undefined terminal receipt.');
            return undefined;
        }
        const metadata = reply.sourceOrdinary;
        if (metadata === undefined) return reply.result;
        const config = invocation.config as Record<string, unknown>;
        const type = config.type === undefined ? 'normal' : config.type;
        if (invocation.method !== 'sourceOrdinary' || config.dryRun !== false || !['normal', 'regenerate', 'continue', 'swipe', 'impersonate'].includes(String(type))
            || typeof reply.result !== 'string' || !object(metadata) || typeof metadata.messageChunk !== 'string'
            || metadata.fromStream !== undefined && metadata.fromStream !== true) throw new Error('Invalid source ordinary terminal metadata.');
        return Object.defineProperties(new String(reply.result), { messageChunk: { value: metadata.messageChunk }, ...(metadata.fromStream === true ? { fromStream: { value: true } } : {}) });
    };
    const pump = async (invocation: Invocation) => {
        if (disposed || invocation.stopped) return;
        if (host.beforeAdmission) {
            await host.beforeAdmission();
            if (disposed || invocation.stopped) return;
        }
        invocation.ignoredMessages = host.readIgnoredMessages?.();
        if (disposed || invocation.stopped) return;
        invocation.dispatched = true;
        await host.request('generation.start', { invocationId: invocation.invocationId, method: invocation.method, config: invocation.config,
            ...(invocation.ignoredMessages === undefined ? {} : { ignoredMessages: invocation.ignoredMessages }),
        });
        while (!disposed && !invocation.stopped) {
            checkCallbackFailure(invocation);
            const reply = await observe(invocation);
            if (disposed || invocation.stopped) return;
            checkCallbackFailure(invocation);
            if (!object(reply)) throw new Error('Invalid managed generation observation.');
            if (reply.state === 'done' && reply.sourceQuietUnblocked === true && sourceQuietControls.has(invocation)) await unblockSourceQuiet(invocation);
            if (reply.requiresReview === true && reply.state === 'done') {
                const result = sourceOrdinaryTerminalResult(invocation, reply);
                invocation.stopped = true;
                release(invocation);
                // No new transcript HTML executes in this reviewed realm.
                host.diagnostic(new Error('The source generation committed a transcript change. Destroy this realm and inspect again before running source code.'));
                return result;
            }
            if (reply.state === 'done') {
                const result = sourceOrdinaryTerminalResult(invocation, reply);
                invocation.stopped = true;
                release(invocation);
                return result;
            }
            if (reply.state === 'error' && reply.sourceQuietUnblocked === true) await unblockSourceQuiet(invocation);
            if (reply.state === 'error') {
                const failure = object(reply.error) ? reply.error : {};
                const error = new Error(typeof failure.message === 'string' ? failure.message : 'Managed generation failed. Inspect its retained journal; do not replay.');
                Object.assign(error, { code: failure.code, details: failure.details, observation: reply.observation });
                invocation.stopped = true;
                release(invocation);
                throw error;
            }
            if (reply.state === 'callback') {
                if (typeof reply.macroEpoch !== 'number' || !Number.isSafeInteger(reply.macroEpoch) || reply.macroEpoch < 0 || invocation.macroEpoch !== undefined && reply.macroEpoch < invocation.macroEpoch) throw new Error('Invalid managed generation callback macro epoch.');
                const callbackId = reply.callbackId;
                if (invocation.callbackPending) {
                    if (invocation.callbackPending.id !== callbackId) throw new Error('Managed generation returned a new callback before the previous callback completed.');
                } else if (typeof callbackId !== 'string' || !invocation.callbacks.has(callbackId)) {
                    const pending = { id: callbackId };
                    invocation.callbackPending = pending;
                    void callback(invocation, reply).then(() => {
                        if (invocation.callbackPending === pending) {
                            invocation.callbackPending = undefined;
                            invocation.wake?.();
                        }
                    }, error => {
                        if (!disposed && !invocation.stopped) invocation.callbackFailure = { error };
                        if (invocation.callbackPending === pending) {
                            invocation.callbackPending = undefined;
                            invocation.wake?.();
                        }
                    });
                }
            } else if (reply.state !== 'pending') throw new Error('Invalid managed generation observation state.');
            if (!disposed && !invocation.stopped) await sleep(invocation);
            checkCallbackFailure(invocation);
        }
    };
    const generate = (method: 'generate' | 'generateRaw', input: unknown = {}) => {
        try {
            assertEnabled();
            if (!object(input)) throw new TypeError('Managed generation configuration must be an object.');
            if (active.size >= 8) throw new RangeError('Too many active managed browser generations.');
            if (input.generation_id !== undefined && (typeof input.generation_id !== 'string' || input.generation_id.length > 200)) throw new TypeError('generation_id must be a string of at most 200 characters.');
            const sourceId = typeof input.generation_id === 'string' && input.generation_id ? input.generation_id : uuid();
            input.generation_id = sourceId;
            let reject!: (error: Error) => void;
            const cancelled = new Promise<never>((_resolve, fail) => { reject = fail; });
            const invocation: Invocation = { invocationId: uuid(), method, config: {}, original: input, sourceId, stopped: false, stoppedNotified: false, filters: new Map(), filterIds: new WeakMap(), callbacks: new Set(), callbackController: new AbortController(), reject };
            const images: ImageFile[] = [];
            invocation.config = serialize(input, invocation, images);
            active.set(invocation.invocationId, invocation);
            if (active.size === 1) host.onActiveChange?.(true);
            const execution = (async () => {
                const config = invocation.config as Record<string, unknown>;
                const useRegistered = config.client_tool_execution === true && config.tools === undefined;
                const tools = useRegistered && host.functionTools ? await host.functionTools.snapshot({ assertActive: () => assertSourceStreamActive(invocation) }) : undefined;
                assertSourceStreamActive(invocation);
                if (tools?.length) {
                    if (config.tool_metadata !== undefined) throw new TypeError('Registered function tools cannot be combined with explicit tool_metadata.');
                    const catalog = serialize(tools.map(tool => tool.definition));
                    invocation.functionTools = new Map(tools.map(tool => [tool.definition.function.name, tool]));
                    Object.assign(config, { tools: catalog, client_tool_execution: true, tool_metadata: Object.fromEntries(tools.map(tool => [tool.definition.function.name, { displayName: tool.displayName, stealth: tool.stealth }])) });
                }
                if (images.length) await encodeImages(invocation.config as Record<string, unknown>, images, invocation);
                return pump(invocation);
            })();
            return Promise.race([execution, cancelled]).catch(error => {
                if (!invocation.stopped && !disposed) {
                    // A transport failure is uncertain, never a new admission or an automatic retry.
                    host.diagnostic(error);
                    cancel(invocation, errorOf(error).message);
                }
                throw error;
            }).finally(() => release(invocation));
        } catch (error) { return Promise.reject(error); }
    };
    const generateSource = (method: 'sourceRawData' | 'sourceRaw' | 'sourceQuiet' | 'sourceOrdinary', input: unknown = {}, signal?: AbortSignal, captureReply?: Invocation['captureReply']) => {
        try {
            // Both approvals and the data-bound source runtime are required before
            // getters, prompt construction or macro side effects can run.
            assertEnabled();
            if (!host.source || !host.eventSource.on || !host.eventSource.removeListener) throw new Error('Source generation requires independent generation and account-data approval and a bound source runtime.');
            if (active.size + sourceActive.size >= 8) throw new RangeError('Too many active managed browser generations.');
            let config: unknown;
            let messages: unknown[] | undefined;
            if (method === 'sourceOrdinary') {
                if (!object(input)) throw new TypeError('Source Generate options must be an object.');
                config = serialize(input);
            } else if (method === 'sourceQuiet') {
                const { quietPrompt = '', quietToLoud = false, skipWIAN = false, quietImage = null, quietName = null, responseLength = null, forceChId = null, jsonSchema = null, removeReasoning = true, trimToSentence = false } = input as Record<string, unknown>;
                config = serialize({ quietPrompt: quietPrompt ?? '', quietToLoud: quietToLoud ?? false, skipWIAN: skipWIAN ?? false,
                    quietName: quietName ?? null, forceChId: forceChId ?? null, ...(quietImage == null ? {} : { quietImage }),
                    ...(typeof responseLength === 'number' && responseLength > 0 ? { responseLength } : {}),
                    ...(jsonSchema ? { jsonSchema } : {}), removeReasoning: Boolean(removeReasoning), trimToSentence: Boolean(trimToSentence) });
            } else {
                const { prompt = '', api = null, instructOverride = false, quietToLoud = false, systemPrompt = '', responseLength = null, trimNames = true, prefill = '', jsonSchema = null } = input as Record<string, unknown>;
                const mainApi = api || host.source.getMainApi();
                if (mainApi !== 'openai') throw new Error('Source raw generation supports only the Chat Completion openai API.');
                // Raw constructors retain the original caller's mutable array identity.
                messages = host.source.createRawPrompt(prompt, mainApi, instructOverride, quietToLoud, systemPrompt, prefill);
                config = serialize({ messages, stoppingStrings: host.source.getStoppingStrings(),
                    ...(typeof responseLength === 'number' && responseLength > 0 ? { responseLength } : {}),
                    ...(jsonSchema ? { jsonSchema } : {}), ...(method === 'sourceRaw' ? { trimNames } : {}),
                });
            }
            let reject!: (error: Error) => void;
            const cancelled = new Promise<never>((_resolve, fail) => { reject = fail; });
            const invocation: Invocation = { invocationId: uuid(), method, config, captureReply, original: {}, sourceId: '', sourceMessages: messages,
                sourceMainApi: method === 'sourceQuiet' || method === 'sourceOrdinary' ? String(host.source.getMainApi()) : undefined,
                stopped: false, stoppedNotified: false, filters: new Map(), filterIds: new WeakMap(), callbacks: new Set(), callbackController: new AbortController(), reject };
            invocation.abortSource = (generationId?: unknown) => {
                // Raw source calls subscribe to every stopped event. Quiet owns
                // Generate's signal; only the unscoped main-stop notification is
                // also a cancellation fence for its pre-controller lifecycle.
                if (!['sourceQuiet', 'sourceOrdinary'].includes(method) || generationId === undefined) cancel(invocation, 'Cancelled by stop event. Inspect the retained journal; no request was replayed.');
            };
            sourceActive.set(invocation.invocationId, invocation);
            if (signal) bindQuietSignal(invocation, signal);
            host.eventSource.on('generation_stopped', invocation.abortSource);
            return Promise.race([pump(invocation), cancelled]).catch(error => {
                if (!invocation.stopped && !disposed) {
                    host.diagnostic(error);
                    cancel(invocation, errorOf(error).message);
                }
                throw error;
            }).finally(() => release(invocation));
        } catch (error) { return Promise.reject(error); }
    };
    const generateSourceRawData = (params?: unknown) => generateSource('sourceRawData', params);
    const generateSourceRaw = (...args: unknown[]): Promise<string> => {
        let params = args[0];
        if (args.length && typeof params !== 'object') {
            const [prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength, trimNames, prefill, jsonSchema] = args;
            params = { prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength, trimNames, prefill, jsonSchema };
        }
        return generateSource('sourceRaw', params) as Promise<string>;
    };
    const generateSourceQuiet = (...args: unknown[]): Promise<string | undefined> => {
        let params = args[0];
        if (args.length && typeof params !== 'object') {
            const [quietPrompt, quietToLoud, skipWIAN, quietImage, quietName, responseLength, forceChId, jsonSchema] = args;
            params = { quietPrompt, quietToLoud, skipWIAN, quietImage, quietName, responseLength, forceChId, jsonSchema };
        }
        // The reviewed Slash adapter may bind its native cancellation signal;
        // positional source arguments retain their original quietToLoud meaning.
        const signal = args[0] !== null && typeof args[0] === 'object' ? args[1] : undefined;
        if (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) return Promise.reject(new Error('Source quiet signal is invalid or already aborted.'));
        return generateSource('sourceQuiet', params, signal as AbortSignal | undefined) as Promise<string | undefined>;
    };
    const askSourceCharacter = async (askAvatar: string, signal: AbortSignal) => {
        if (!host.source?.publishOrdinaryTranscript || !host.source.takeInput || signal.aborted) throw Error('Source /ask requires active live transcript approval.');
        // A listener may append another row after publication. Never return an unrelated tail.
        let saved: Record<string, unknown> | undefined;
        const result = await generateSource('sourceOrdinary', { type: 'normal', options: {}, input: '', dryRun: false, askAvatar }, signal, message => { saved = message; });
        if (result && !saved) throw Error('Missing saved /ask reply. Inspect the transcript; do not replay.');
        return result ? saved : undefined;
    };
    const generateSourceOrdinary = (type: unknown, options: unknown = {}, dryRun: unknown = false): Promise<string | undefined> => {
        if (!host.source?.takeInput || !object(options) || typeof dryRun !== 'boolean') return Promise.reject(new TypeError('Source Generate requires literal options, a boolean dryRun and its actual input adapter.'));
        const { signal, ...sourceOptions } = options;
        if (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) return Promise.reject(new Error('Source Generate signal is invalid or already aborted.'));
        return generateSource('sourceOrdinary', { type, options: sourceOptions, input: '', dryRun }, signal as AbortSignal | undefined) as Promise<string | undefined>;
    };
    const regenerateSourceGroup = (signal?: AbortSignal): Promise<string | undefined> => {
        if (!host.source?.takeInput) return Promise.reject(new TypeError('Source group regeneration requires its actual input adapter.'));
        if (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) return Promise.reject(new Error('Source group regeneration signal is invalid or already aborted.'));
        return generateSource('sourceOrdinary', { type: 'normal', options: {}, input: '', dryRun: false, regenerateGroup: true }, signal) as Promise<string | undefined>;
    };
    const prompts = installPrompts({ enabled: host.enabled, request: host.request, collectExtensionPrompts: host.collectExtensionPrompts, diagnostic: host.diagnostic, serialize, uuid, assertEnabled });
    const api = {
        generate: (config?: unknown) => generate('generate', config),
        generateRaw: (config?: unknown) => generate('generateRaw', config),
        stopGenerationById(id: string) {
            let stopped = false;
            for (const invocation of [...active.values()]) if (invocation.sourceId === id) stopped = cancel(invocation, 'Managed generation cancelled. Inspect the retained journal for its outcome; it was not replayed.', true) || stopped;
            return stopped;
        },
        stopAllGeneration() {
            for (const invocation of [...active.values()]) cancel(invocation, 'Managed generation cancelled. Inspect the retained journal for its outcome; it was not replayed.', true);
            return true;
        },
        async getModelList(option?: unknown) { assertEnabled(); return host.request('generation.models', { ...(option === undefined ? {} : { option: serialize(option) }) }); },
        getProxyPresetNames() { assertEnabled(); return proxyPresetNames.slice(); },
        injectPrompts: prompts.injectPrompts,
        uninjectPrompts: prompts.uninjectPrompts,
    };
    const install = (value: unknown) => {
        if (value !== null && (typeof value === 'object' || typeof value === 'function')) Object.assign(value, api);
        return value;
    };
    const previous = Object.getOwnPropertyDescriptor(w, 'TavernHelper');
    let helper = install(w.TavernHelper);
    // Source bundles commonly assign their public object after host startup.
    Object.defineProperty(w, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: value => {
        previous?.set?.call(w, value);
        helper = install(previous?.get ? previous.get.call(w) : value);
    } });
    const stopBoundGenerations = () => {
        if (disposed) return false;
        let stopped = false;
        // No await or user callback can add a newly configured binding during cancellation.
        for (const invocation of stopBound) stopped = cancel(invocation, 'Managed generation cancelled by the source stop button. Inspect the retained journal for its outcome; it was not replayed.', true) || stopped;
        return stopped;
    };
    const stopSourceQuietGenerations = () => {
        for (const invocation of [...sourceActive.values()]) if (invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary') cancel(invocation, 'Cancelled by stop event. Inspect the retained journal; no request was replayed.');
    };
    const setSourceAbortSignal = (signal: AbortSignal | null) => {
        for (const invocation of [...sourceActive.values()]) if ((invocation.method === 'sourceQuiet' || invocation.method === 'sourceOrdinary') && invocation.sourceSignal && !invocation.sourceSignalLocked) bindQuietSignal(invocation, signal);
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        prompts.dispose();
        host.worldInfo?.dispose();
        for (const invocation of [...active.values(), ...sourceActive.values()]) cancel(invocation, 'Managed browser generation realm was disposed. Inspect the retained journal; no request was replayed.');
    };
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    return { dispose, stopBoundGenerations, stopSourceQuietGenerations, setSourceAbortSignal, generateSourceRawData, generateSourceRaw, generateSourceQuiet, generateSourceOrdinary, askSourceCharacter, regenerateSourceGroup };
}
