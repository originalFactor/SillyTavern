import { ApiError, requireObject } from './contract.js';
import { listCharactersSync, readCharacterSync } from './session.js';
import { createNativeChatApi } from './tavern-helper-chat-api.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

type Data = Record<string, unknown>;
const record = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};

/** Source catalog order is shared by character-scoped helper lookups. */
export function lookupNativeRawCharacter(host: NativeHelperHost, name: unknown, mode: 'selection' | 'speaker' = 'selection') {
    if (typeof name !== 'string') throw new ApiError(400, 'validation', 'Character name must be text.');
    host.assertActive();
    const selected = host.selection();
    const items = listCharactersSync(host.session());
    host.assertActive();
    if (selected.characterId !== host.selection().characterId) throw new ApiError(409, 'conflict', 'The selected character changed during lookup.');
    // Only source reads opt into the temporary member. Writes still require a real selection.
    const speaker = mode === 'speaker' && name === 'current' ? host.draftedSpeaker?.() : undefined;
    if (speaker && items[speaker.index]?.avatar !== speaker.avatar) throw new ApiError(409, 'conflict', 'The drafted character catalog changed.');
    const sought = name.toLowerCase();
    const index = name === 'current' ? speaker?.index ?? items.findIndex(item => item.id === selected.characterId)
        : items.findIndex(item => item.name.toLowerCase() === sought || item.avatar.toLowerCase() === sought);
    return { item: items[index], index, selected, items, speaker };
}

/** Detached source-synchronous card snapshots, never a mutable browser catalog reference. */
export function createNativeRawCharacterApi(host: NativeHelperHost) {
    const chats = createNativeChatApi(host);
    class RawCharacter {
        private readonly snapshot: Data & { data?: { extensions?: Data; character_book?: unknown } };
        constructor(value: unknown) {
            this.snapshot = requireObject(value, 'Raw character data');
        }
        static find(input: unknown = {}) {
            const options = requireObject(input, 'Raw character lookup');
            if (Object.keys(options).some(key => key !== 'name')) throw new ApiError(400, 'validation', 'Unknown raw character lookup field.');
            const name = options.name === undefined ? 'current' : options.name;
            const { item, selected: before } = lookupNativeRawCharacter(host, name, 'speaker');
            if (!item) return null;
            const character = readCharacterSync(host.session(), item.id);
            host.assertActive();
            if (before.characterId !== host.selection().characterId) throw new ApiError(409, 'conflict', 'The selected character changed during lookup.');
            const data = { ...character.data, ...record(character.raw.data) };
            return {
                ...character.raw, avatar: character.avatar, name: character.name,
                description: data.description, personality: data.personality, scenario: data.scenario,
                first_mes: data.first_mes, mes_example: data.mes_example, data,
            };
        }
        static findIndex(name: unknown = 'current') { return lookupNativeRawCharacter(host, name, 'speaker').index; }
        static getChatsFromFiles(data?: unknown, isGroupChat = false) {
            host.assertActive();
            return (chats.getChatHistoryDetail as (data: unknown, isGroupChat: boolean) => Promise<unknown>)(data, isGroupChat);
        }
        getCardData() { host.assertActive(); return this.snapshot; }
        getAvatarId() { host.assertActive(); return this.snapshot.avatar || ''; }
        getRegexScripts() { host.assertActive(); return this.snapshot.data?.extensions?.regex_scripts || []; }
        getCharacterBook() { host.assertActive(); return this.snapshot.data?.character_book || null; }
        getWorldName() { host.assertActive(); return this.snapshot.data?.extensions?.world || ''; }
    }
    const getCharData = (name?: unknown) => {
        name = name || 'current';
        try {
            return RawCharacter.find({ name });
        } catch (err) {
            const error = err as Error;
            throw new Error(`获取${name ? ` '${name}' ` : '未知'}角色卡数据失败: ${error.message}`);
        }
    };
    return { RawCharacter, getCharData };
}
