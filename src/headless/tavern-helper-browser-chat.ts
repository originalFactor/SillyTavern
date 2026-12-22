import { ApiError } from './contract.js';
import {
    admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation,
    type BrowserExecutionOperationReceipt, type BrowserExecutionOwnerIdentity,
} from './tavern-helper-browser-owner.js';
import { type TemporaryChat, prepareNativeBrowserChatMutation, validateChatSave, type PreparedNativeBrowserChatMutation } from './tavern-helper-chat-api.js';
import { prepareNativeChatImport } from './chat-import.js';
import type { HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export const BROWSER_CHAT_OPERATIONS: Record<string, true> = {
    'chat.set': true,
    'chat.save': true,
    'chat.set-legacy': true,
    'chat.create': true,
    'chat.delete': true,
    'chat.rotate': true,
    'chat.import': true,
};

type Data = Record<string, unknown>;
type BrowserChatHost = {
    session: HeadlessSession;
    identity: BrowserExecutionOwnerIdentity;
    selection: HelperSelection;
    temporary?: TemporaryChat;
    signal: AbortSignal;
    assertActive(): void;
    selectionNow(): HelperSelection;
    beforeCommit(): Promise<void>;
};

export interface BrowserChatService {
    dispatch(operation: string, args: Data, requestId: string): Promise<BrowserExecutionOperationReceipt>;
}

function invalid(message: string): never { throw new ApiError(400, 'validation', message); }
function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
function record(value: unknown, name: string): Data {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid(`${name} must be a plain object.`);
    return value as Data;
}
function only(value: Data, fields: readonly string[], name: string) {
    if (Object.keys(value).some(key => !fields.includes(key))) invalid(`${name} contains an unsupported field.`);
}
function integer(value: unknown, name: string): number {
    if (!Number.isSafeInteger(value)) invalid(`${name} must be a safe integer.`);
    return value as number;
}
function refresh(value: unknown) {
    if (value !== undefined && value !== 'none' && value !== 'affected' && value !== 'all') invalid('refresh must be none, affected, or all.');
}
function options(value: unknown, allowed: readonly string[], name: string): Data {
    if (value === undefined) return {};
    const result = record(value, name);
    only(result, allowed, name);
    refresh(result.refresh);
    return result;
}
function jsonObject(value: unknown, name: string) {
    if (value !== undefined) record(value, name);
}
function text(value: unknown, name: string) {
    if (value !== undefined && typeof value !== 'string') invalid(`${name} must be text.`);
}
function boolean(value: unknown, name: string) {
    if (value !== undefined && typeof value !== 'boolean') invalid(`${name} must be a boolean.`);
}
function strings(value: unknown, name: string) {
    if (value !== undefined && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) invalid(`${name} must be an array of text.`);
}
function objects(value: unknown, name: string) {
    if (value !== undefined && (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' || Array.isArray(item) || Object.getPrototypeOf(item) !== Object.prototype))) invalid(`${name} must be an array of plain objects.`);
}
function validate(operation: string, input: unknown): Data {
    const args = record(input, 'Browser chat arguments');
    if (operation === 'chat.import') {
        only(args, ['name', 'content'], 'chat.import arguments');
        if (typeof args.name !== 'string' || typeof args.content !== 'string') invalid('Chat import name and content must be text.');
        return args;
    }
    if (operation === 'chat.save') {
        only(args, ['messages', 'metadata'], 'chat.save arguments');
        validateChatSave(args.messages, args.metadata);
        return args;
    }
    if (operation === 'chat.set-legacy') {
        only(args, ['fieldValues', 'messageId', 'options'], 'chat.set-legacy arguments');
        integer(args.messageId, 'messageId');
        if (typeof args.fieldValues !== 'string') {
            const fields = record(args.fieldValues, 'fieldValues');
            text(fields.message, 'message'); jsonObject(fields.data, 'data');
        }
        if (args.options !== undefined) {
            const opts = record(args.options, 'chat.set-legacy options');
            only(opts, ['swipe_id', 'refresh'], 'chat.set-legacy options');
            if (opts.swipe_id !== undefined && opts.swipe_id !== 'current' && integer(opts.swipe_id, 'swipe_id') < 0) invalid('swipe_id must be current or a non-negative integer.');
            if (opts.refresh !== undefined && !['none', 'display_current', 'display_and_render_current', 'all'].includes(opts.refresh as string)) invalid('Invalid legacy refresh mode.');
        }
        return args;
    }
    if (operation === 'chat.set') {
        only(args, ['messages', 'options'], 'chat.set arguments');
        if (!Array.isArray(args.messages)) invalid('chat.set messages must be an array.');
        for (const value of args.messages) {
            const message = record(value, 'chat.set message');
            only(message, ['message_id', 'name', 'role', 'is_hidden', 'message', 'data', 'extra', 'swipe_id', 'swipes', 'swipes_data', 'swipes_info'], 'chat.set message');
            integer(message.message_id, 'message_id');
            text(message.name, 'name');
            if (message.role !== undefined && !['system', 'assistant', 'user'].includes(message.role as string)) invalid('role must be system, assistant, or user.');
            boolean(message.is_hidden, 'is_hidden');
            text(message.message, 'message');
            jsonObject(message.data, 'data'); jsonObject(message.extra, 'extra');
            if (message.swipe_id !== undefined) integer(message.swipe_id, 'swipe_id');
            strings(message.swipes, 'swipes'); objects(message.swipes_data, 'swipes_data'); objects(message.swipes_info, 'swipes_info');
        }
        options(args.options, ['refresh'], 'chat.set options');
        return args;
    }
    if (operation === 'chat.create') {
        only(args, ['messages', 'options'], 'chat.create arguments');
        if (!Array.isArray(args.messages)) invalid('chat.create messages must be an array.');
        for (const value of args.messages) {
            const message = record(value, 'chat.create message');
            only(message, ['name', 'role', 'is_hidden', 'message', 'data', 'extra'], 'chat.create message');
            if (!['system', 'assistant', 'user'].includes(message.role as string)) invalid('role must be system, assistant, or user.');
            text(message.name, 'name');
            boolean(message.is_hidden, 'is_hidden');
            if (typeof message.message !== 'string') invalid('message must be text.');
            jsonObject(message.data, 'data'); jsonObject(message.extra, 'extra');
        }
        const opts = options(args.options, ['insert_at', 'insert_before', 'refresh'], 'chat.create options');
        for (const key of ['insert_at', 'insert_before']) {
            const value = opts[key];
            if (value !== undefined && value !== 'end') integer(value, key);
        }
        return args;
    }
    if (operation === 'chat.delete') {
        only(args, ['messageIds', 'options'], 'chat.delete arguments');
        if (!Array.isArray(args.messageIds)) invalid('chat.delete messageIds must be an array.');
        args.messageIds.forEach((value, index) => integer(value, `messageIds[${index}]`));
        options(args.options, ['refresh'], 'chat.delete options');
        return args;
    }
    if (operation === 'chat.rotate') {
        only(args, ['begin', 'middle', 'end', 'options'], 'chat.rotate arguments');
        integer(args.begin, 'begin'); integer(args.middle, 'middle'); integer(args.end, 'end');
        options(args.options, ['refresh'], 'chat.rotate options');
        return args;
    }
    throw new ApiError(422, 'unsupported', 'Unsupported browser chat operation.');
}
const selectionKey = (value: HelperSelection) => JSON.stringify([value.presetName ?? null, value.characterId ?? null, value.groupId ?? null, value.chatId ?? null, value.temporary ?? false]);

/** Browser writes use native chat transformations and their fenced synchronous publication only. */
export function createBrowserChatService(host: BrowserChatHost): BrowserChatService {
    const identity = { ...host.identity }, selection = { ...host.selection }, scope = selectionKey(selection);
    let retired = false;
    const assertOwnerScope = () => {
        const owner = assertBrowserExecutionOwner(host.session, identity, 'data');
        host.assertActive();
        if (retired || host.signal.aborted || selectionKey(host.selectionNow()) !== scope || selectionKey(owner.selection) !== scope) conflict('The browser chat bridge has stopped or its approved conversation changed.');
    };
    const mutationHost = { temporaryChat: () => host.temporary, session: () => host.session, selection: () => host.selectionNow(), assertActive: assertOwnerScope };
    const observation = (receipt: BrowserExecutionOperationReceipt): BrowserExecutionOperationReceipt => {
        if (receipt.result === undefined) return receipt;
        return { ...receipt, result: { fresh: false, requiresReview: (receipt.result as Data).requiresReview === true } };
    };
    const failed = (error: unknown): BrowserExecutionOperationReceipt => ({
        dispatchAuthorized: false, status: 'done',
        error: error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'validation', message: 'Invalid browser chat operation.' },
    });
    const finish = (requestId: string, completion: { result?: unknown; error?: { code: string; message: string } }) => {
        try { return finishBrowserExecutionOperation(host.session, identity, { requestId, ...completion }); }
        catch {
            retired = true;
            throw new ApiError(503, 'unknown', 'The native chat receipt could not be confirmed. Inspect the selected conversation; do not retry.');
        }
    };
    const finishFailure = (requestId: string, error: unknown) => {
        retired = true;
        const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Native chat preparation failed. Inspect the selected conversation before another action.' };
        const receipt = finish(requestId, { error: failure });
        if (receipt.status !== 'done' || !receipt.error || receipt.error.code !== failure.code || receipt.error.message !== failure.message) {
            retired = true;
            throw new ApiError(503, 'unknown', 'The native chat receipt could not be confirmed. Inspect the selected conversation; do not retry.');
        }
        return receipt;
    };

    return {
        async dispatch(operation, input, requestId) {
            if (!Object.hasOwn(BROWSER_CHAT_OPERATIONS, operation)) throw new ApiError(422, 'unsupported', 'Unsupported browser chat operation.');
            let args: Data;
            try { args = validate(operation, input); }
            catch (error) { return failed(error); }
            assertOwnerScope();
            const admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) return observation(admitted);

            let prepared: PreparedNativeBrowserChatMutation;
            try {
                assertOwnerScope();
                if (operation === 'chat.import') {
                    if (!selection.characterId) conflict('Select a character before importing a chat.');
                    const imported = await prepareNativeChatImport(host.session, selection.characterId, { chatId: args.name as string, content: args.content as string }, assertOwnerScope);
                    prepared = { changed: true, assertCurrent: imported.assertCurrent, publish() { imported.publish(); return true; } };
                } else {
                    prepared = await prepareNativeBrowserChatMutation(mutationHost, operation, args);
                }
                assertOwnerScope();
                await host.beforeCommit();
                assertOwnerScope();
                prepared.assertCurrent();
            } catch (error) {
                return finishFailure(requestId, error);
            }

            let published = false;
            if (prepared.changed) {
                try {
                    published = prepared.publish();
                    if (!published) throw new Error('Native chat publication did not occur.');
                    retired = !host.temporary;
                } catch {
                    retired = true;
                    return finishFailure(requestId, new ApiError(503, 'unknown', 'Native chat publication could not be confirmed. Inspect the selected conversation; do not retry.'));
                }
            }
            const result = { fresh: true, requiresReview: retired };
            const receipt = finish(requestId, { result });
            if (receipt.status !== 'done' || receipt.result === undefined || receipt.error !== undefined
                || (receipt.result as Data).fresh !== true || (receipt.result as Data).requiresReview !== retired
                || Object.keys(receipt.result as Data).length !== 2) {
                retired = true;
                throw new ApiError(503, 'unknown', 'The native chat receipt could not be confirmed. Inspect the selected conversation; do not retry.');
            }
            return receipt;
        },
    };
}
