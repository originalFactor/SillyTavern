import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeSlashArguments } from './slash-runtime/index.js';
import { ApiError } from './contract.js';
import { deleteCharacter } from './character-management.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { listChats, readCharacter, readSettings, writeSettings } from './session.js';

/** Confirm the inspected target before revision-fenced removal; never infer browser selection transitions. */
export async function deleteNativeSlashCharacter(host: NativeHelperHost, args: NativeSlashArguments, confirm: (name: string, deleteChats: boolean) => Promise<boolean>): Promise<string> {
    host.assertActive();
    for (const key of ['char', 'deleteChats', 'silent']) {
        if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(`${key} must be text, not a closure or array.`);
    }
    const selection = host.selection();
    if (!args.char && !selection.characterId) {
        host.diagnostic('No character selected and no char argument provided.');
        return 'false';
    }
    const deleteChats = ['on', 'true', '1'].includes(String(args.deleteChats).trim().toLowerCase());
    const silent = ['on', 'true', '1'].includes(String(args.silent).trim().toLowerCase());
    const target = await findNativeSlashCharacter(host, args.char as string || `${selection.characterId}.png`);
    host.assertActive();
    if (!target) {
        host.diagnostic(`Character "${args.char}" not found.`);
        return 'false';
    }
    if (!silent) {
        const approved = await confirm(target.name, deleteChats);
        host.assertActive();
        if (!approved) return 'false';
    }
    const session = host.session();
    const current = await readCharacter(session, target.id);
    host.assertActive();
    if (current.revision !== target.revision) throw new ApiError(409, 'conflict', 'Character changed. Refresh before deleting.');
    const chats = deleteChats ? await listChats(session, current.id) : [];
    host.assertActive();
    if (host.flushSettings) {
        await host.flushSettings();
        host.assertActive();
    }
    const settings = readSettings(session.directories);
    host.assertActive();
    try {
        deleteCharacter(session, current.id, current.revision, deleteChats, {
            preserveChats: !deleteChats, assertActive: () => host.assertActive(),
        });
    } catch (error) {
        if (error instanceof ApiError && ['conflict', 'not_found', 'validation'].includes(error.code)) throw error;
        throw new ApiError(500, 'unknown', 'Character or chat deletion could not be confirmed. Inspect saved state; do not replay it.');
    }
    // No await separates the latest settings snapshot, deletion and tag cleanup.
    if (settings.tag_map && Object.hasOwn(settings.tag_map, current.avatar)) {
        delete settings.tag_map[current.avatar];
        try { writeSettings(session.directories, settings); }
        catch { throw new ApiError(500, 'unknown', 'Character was deleted but account tag cleanup could not be confirmed. Inspect saved state; do not replay it.'); }
    }
    host.assertActive();
    chats.sort((a, b) => a.fileName.localeCompare(b.fileName)).reverse();
    for (const chat of chats) {
        await host.emit('chat_deleted', [chat.fileName.replace('.jsonl', '')]);
        host.assertActive();
    }
    const character = { ...current.raw, ...current.data, data: current.raw.data ?? current.data,
        name: current.name, avatar: current.avatar, shallow: false,
        ...(current.id === selection.characterId ? { chat: selection.chatId } : {}) };
    await host.emit('characterDeleted', [{ id: target.index, character }]);
    host.assertActive();
    return 'true';
}
