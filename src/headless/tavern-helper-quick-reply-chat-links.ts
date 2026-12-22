import { ApiError } from './contract.js';
import { prepareNativeChatQuickReplyBinding } from './tavern-helper-chat-api.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { editNativeQuickReplySetLinks, type NativeQuickReplySetLinkEdit } from './tavern-helper-quick-reply-links.js';
import { listNativeQuickReplySets } from './tavern-helper-quick-replies.js';

const DIRECTORY_KEYS = ['root', 'quickreplies', 'characters', 'chats', 'groups', 'groupChats'] as const;
const SELECTION_KEYS = ['characterId', 'groupId', 'chatId', 'presetName'] as const;

/** Source chat set-link edits publish only the selected transcript's Quick Reply metadata. */
export async function updateNativeQuickReplyChatSet(host: NativeHelperHost, edit: NativeQuickReplySetLinkEdit): Promise<boolean> {
    host.assertActive();
    const session = host.session(), selection = { ...host.selection() };
    const handle = session.handle, directories = DIRECTORY_KEYS.map(key => session.directories[key]);
    const requestUser = host.request?.user, requestHandle = requestUser?.profile?.handle;
    const requestDirectories = DIRECTORY_KEYS.map(key => requestUser?.directories?.[key]);
    const assertContext = () => {
        host.assertActive();
        const current = host.session(), selected = host.selection(), user = host.request?.user;
        if (current.handle !== handle || DIRECTORY_KEYS.some((key, index) => current.directories[key] !== directories[index])
            || user?.profile?.handle !== requestHandle || DIRECTORY_KEYS.some((key, index) => user?.directories?.[key] !== requestDirectories[index])
            || SELECTION_KEYS.some(key => selected[key] !== selection[key])) {
            throw new ApiError(409, 'conflict', 'Quick Reply context changed while the chat set edit was pending.');
        }
    };
    // Upstream returns before resolving the named set when no chat config is active.
    if (!selection.chatId || (!selection.characterId && !selection.groupId)) return true;
    const requested = { ...edit, isVisible: edit.isVisible === undefined ? true : edit.isVisible };
    const guardedHost: NativeHelperHost = {
        ...host,
        session: () => host.session(),
        selection: () => host.selection(),
        assertActive: assertContext,
        flushSettings: host.flushSettings ? () => host.flushSettings!() : undefined,
        publishNativeEffect: host.publishNativeEffect ? publish => host.publishNativeEffect!(publish) : undefined,
    };
    const binding = prepareNativeChatQuickReplyBinding(guardedHost);
    // Capture the raw transcript and owner before either queued-save barrier can yield.
    try {
        const pending = host.flushSettings?.();
        if (pending) await pending;
    } catch (error) {
        binding.assertCurrent();
        throw error;
    }
    binding.assertCurrent();
    let found: boolean;
    try {
        found = (await listNativeQuickReplySets(guardedHost, 'all')).includes(requested.name);
    } catch (error) {
        binding.assertCurrent();
        throw error;
    }
    binding.assertCurrent();
    if (!found) return false;
    const result = editNativeQuickReplySetLinks(binding.configuration, requested);
    if (result.changed) binding.commit(result.config);
    return true;
}
