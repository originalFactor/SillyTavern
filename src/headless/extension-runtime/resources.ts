type ApiRequestInit = RequestInit & { timeoutMs?: number };

const personaDescriptorFields = ['description', 'title', 'position', 'depth', 'role', 'lorebook', 'connections'];
const sourcePersonaFields = ['personas', 'persona_descriptions', 'default_persona', 'persona_show_notifications', 'persona_auto_lock', 'persona_allow_multi_connections', 'persona_description', 'persona_description_position', 'persona_description_depth', 'persona_description_role', 'persona_description_lorebook'];

export type ExtensionChatSelection = { kind: 'character'; id: string; chatId?: string } | { kind: 'group'; id: string; chatId: string };

// Parent-only adapter. Extension messages select an operation, never an API
// path, URL, method, header or revision. Authentication stays in the bound API.
export function createExtensionResourceReader(api: <T>(path: string, init?: ApiRequestInit) => Promise<T>, signal?: AbortSignal, options: { selection?: ExtensionChatSelection; allowPersonaSelection?: boolean; freshChatReads?: boolean; sourcePersonas?: boolean; extensionStates?: boolean; isCurrent?: () => boolean; printMessages?: (signal?: AbortSignal) => Promise<void>; setSendButtonsEnabled?: (enabled: boolean, signal: AbortSignal) => void; initializeAuthorsNote?: (signal?: AbortSignal) => Promise<void>; officeProbe?: () => Promise<{ ok: boolean }>; officeParse?: (data: unknown) => Promise<{ ok: boolean; text?: string }>; reloadCurrentChat?: (signal?: AbortSignal) => Promise<void> } = {}) {
    const checkCurrent = () => { if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.'); };
    // Capture parent-owned identity. A frame can neither supply nor retarget it.
    const selection = options.selection && { ...options.selection };
    let personaRevision: string | undefined;
    let personaIds = new Set<string>();
    let personaReads = 0;
    let selecting = false, selectionFailed = false;
    const safeId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim() && !/[\\/\x00-\x1f\x7f]/.test(value) && !['.', '..'].includes(value);
    const checkSelection = () => {
        if (selection && (!['character', 'group'].includes(selection.kind) || !safeId(selection.id) || (selection.chatId === undefined ? selection.kind !== 'character' : !safeId(selection.chatId)))) throw Error('Invalid native conversation selection.');
    };
    // Shared frame projection for named and active presets, including opaque
    // extension data. Provider connection configuration stays in the parent.
    const presetPrivateKey = /^(?:__proto__|prototype|constructor|api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|key|.*password|secret|.*[_-]secret|custom_include_headers|custom_include_body|custom_exclude_body|custom_url|reverse_proxy|apiurl|api_server|server_urls|streaming_url|azure_base_url|azure_deployment_name|vertexai_region|vertexai_express_project_id|workers_ai_account_id|proxy_preset|proxies|proxy|headers|url)$/i;
    const projectPreset = (value: any, budget: { nodes: number }, depth = 0): any => {
        if (++budget.nodes > 200_000 || depth > 64) throw Error('Preset snapshot nesting or node limit exceeded.');
        if (Array.isArray(value)) return value.map(item => projectPreset(item, budget, depth + 1));
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !presetPrivateKey.test(key)).map(([key, item]) => [key, projectPreset(item, budget, depth + 1)]));
        if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
            try { const url = new URL(value); if (url.username || url.password) return '[redacted]'; } catch { /* Ordinary non-URL text. */ }
        }
        return value;
    };
    let chatSnapshot: Promise<any> | undefined;
    const readChatSnapshot = async () => {
    // No selected native conversation means the source's initial no-chat
    // state. Never replace a missing, failed or oversized selected chat by it.
        checkSelection();
        if (!selection || selection.chatId === undefined) return { bound: false, chat: [], chatMetadata: {} };
        const path = selection.kind === 'group' ? `/groups/${encodeURIComponent(selection.id)}/chats/${encodeURIComponent(selection.chatId)}/snapshot` : `/chats/${encodeURIComponent(selection.chatId)}/snapshot?characterId=${encodeURIComponent(selection.id)}`;
        checkCurrent();
        const result = await api<any>(path, { signal });
        checkCurrent();
        const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value);
        if (!object(result) || new TextEncoder().encode(JSON.stringify(result)).length > 8_392_704 || result.chatId !== selection.chatId || result[selection.kind === 'group' ? 'groupId' : 'characterId'] !== selection.id || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision) || typeof result.headerPresent !== 'boolean' || (selection.kind === 'character' && !result.headerPresent) || !object(result.chatMetadata) || !Array.isArray(result.messages) || result.messages.length > 10000 || result.messages.some((row: any) => !object(row) || Object.hasOwn(row, 'chat_metadata'))) throw Error('Invalid or oversized complete chat snapshot. Update the server and reload the extension.');
        return { bound: true, chat: result.messages, chatMetadata: result.chatMetadata };
    };
    let characterSnapshot: Promise<any> | undefined;
    let groupSnapshot: Promise<any> | undefined;
    let groupRevisions: Map<string, string> | undefined;
    const readGroups = async () => {
        checkCurrent();
        const catalog = await api<any>('/groups', { signal });
        checkCurrent();
        if (!Array.isArray(catalog) || catalog.length > 512 || new TextEncoder().encode(JSON.stringify(catalog)).length > 4_194_304) throw Error('Invalid or oversized group catalog.');
        const revisions = new Map<string, string>();
        const groups = catalog.map(row => {
            const group = row?.group;
            if (!row || !safeId(row.id) || revisions.has(row.id) || typeof row.revision !== 'string' || !/^[a-f0-9]{64}$/.test(row.revision)
                || !group || typeof group.name !== 'string' || group.name.length > 65_536 || !Array.isArray(group.members) || group.members.length > 32
                || group.members.some((member: unknown) => !safeId(member) || !member.endsWith('.png'))) throw Error('Invalid group catalog entry. Repair the directory and reload.');
            revisions.set(row.id, row.revision);
            const chats = group.chats === undefined ? [] : group.chats;
            const disabled = group.disabled_members;
            const invalid = () => { throw Error('Invalid group catalog entry. Repair the directory and reload.'); };
            if (!Array.isArray(chats) || chats.length > 256 || chats.some((chat: unknown) => !safeId(chat)) || new Set(chats).size !== chats.length
                || disabled !== undefined && (!Array.isArray(disabled) || disabled.length > 10000 || disabled.some((member: unknown) => !safeId(member)))) invalid();
            const fields: Record<string, unknown> = {};
            // Only source group fields cross the account-data boundary. Opaque
            // extensions, chat metadata and connection material stay in the parent.
            for (const key of ['avatar_url', 'chat_id', 'allow_self_responses', 'hideMutedSprites', 'fav', 'activation_strategy', 'generation_mode', 'auto_mode_delay', 'generation_mode_join_prefix', 'generation_mode_join_suffix']) {
                const value = group[key];
                if (value === undefined) continue;
                const valid = key === 'avatar_url' ? value === null || typeof value === 'string' && value.length <= 524288
                    : key === 'chat_id' ? value === null || value === '' || safeId(value)
                        : key === 'fav' ? typeof value === 'boolean' || typeof value === 'string' && value.length <= 65536
                            : key === 'allow_self_responses' || key === 'hideMutedSprites' ? typeof value === 'boolean'
                                : key === 'activation_strategy' ? Number.isInteger(value) && value >= 0 && value <= 3
                                    : key === 'generation_mode' ? Number.isInteger(value) && value >= 0 && value <= 2
                                        : key === 'auto_mode_delay' ? Number.isFinite(value) && value >= 0 && value <= 3600
                                            : typeof value === 'string' && value.length <= 4096;
                if (!valid) invalid();
                fields[key] = value;
            }
            return { id: row.id, name: group.name, members: [...group.members], chats: [...chats], ...(disabled === undefined ? {} : { disabled_members: [...disabled] }), ...fields };
        });
        groupRevisions = revisions;
        return groups;
    };
    let enumSnapshot: Promise<any> | undefined;
    const readEnums = async () => {
        checkCurrent();
        const result = await api<any>('/settings', { signal });
        checkCurrent();
        const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value);
        const settings = result?.typed;
        if (!object(settings)) throw Error('Invalid enum settings response.');
        const definitions = settings.tags === undefined
            ? ['Plain Text', 'OpenAI', 'W++', 'Boostyle', 'PList', 'AliChat'].map(name => ({ id: crypto.randomUUID(), name }))
            : settings.tags;
        const assignments = settings.tag_map === undefined ? {} : settings.tag_map;
        const manager = settings.extension_settings?.connectionManager;
        if (manager !== undefined && !object(manager)) throw Error('Invalid connection profile settings.');
        const profiles = manager?.profiles === undefined ? [] : manager.profiles;
        if (!Array.isArray(definitions) || definitions.length > 4096 || !object(assignments) || Object.keys(assignments).length > 10000
            || !Array.isArray(profiles) || profiles.length > 512
            || new TextEncoder().encode(JSON.stringify([definitions, assignments, profiles])).length > 4_194_304) throw Error('Invalid or oversized enum settings.');
        const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max;
        const tags = definitions.map(tag => {
            if (!object(tag) || !text(tag.id, 256) || !tag.id || !text(tag.name, 65_536)
                || (tag.sort_order !== undefined && !Number.isFinite(tag.sort_order))) throw Error('Invalid tag definition.');
            const display: Record<string, unknown> = {};
            for (const key of ['color', 'color2', 'folder_type', 'filter_state', 'class', 'icon', 'title']) {
                if (tag[key] === undefined) continue;
                if (tag[key] !== null && !text(tag[key], key === 'title' ? 65_536 : 256)) throw Error('Invalid tag display field.');
                display[key] = tag[key];
            }
            if (tag.is_hidden_on_character_card !== undefined) {
                if (typeof tag.is_hidden_on_character_card !== 'boolean') throw Error('Invalid tag visibility.');
                display.is_hidden_on_character_card = tag.is_hidden_on_character_card;
            }
            return { id: tag.id, name: tag.name, ...(tag.sort_order === undefined ? {} : { sort_order: tag.sort_order }), ...display };
        });
        const tagMap = Object.fromEntries(Object.entries(assignments).map(([key, value]) => {
            if (!text(key, 256) || !Array.isArray(value) || value.length > 4096 || value.some(id => !text(id, 256))) throw Error('Invalid tag assignments.');
            return [key, [...value]];
        }));
        const connectionProfiles = profiles.map(profile => {
            if (!object(profile) || !text(profile.name, 65_536)) throw Error('Invalid connection profile name.');
            return { name: profile.name };
        });
        const mode = settings.power_user?.tag_sort_mode;
        const tagSortMode = mode === 'alphabetical' || mode === 'by_entries' ? mode : 'manual';
        return { tags, tagMap, tagSortMode, connectionProfiles };
    };
    type CharacterCatalogRow = { id: string; avatar: string; name: string; revision: string };
    type CharacterGroup = { revision: string; members: string[]; chats: string[] };
    const characterObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
    const characterBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const getCharacterResource = async (path: string) => { checkCurrent(); const result = await api<unknown>(path, { signal }); checkCurrent(); return result; };
    const characterCatalog = (value: unknown): CharacterCatalogRow[] => {
        if (!Array.isArray(value) || value.length > 512 || characterBytes(value) > 1_048_576) throw Error('Invalid or oversized character catalog.');
        const ids = new Set<string>();
        return value.map(row => {
            if (!characterObject(row) || !safeId(row.id) || ids.has(row.id) || typeof row.avatar !== 'string' || row.avatar !== `${row.id}.png` || typeof row.name !== 'string' || row.name.length > 65_536 || typeof row.revision !== 'string' || !row.revision || row.revision.length > 256) throw Error('Invalid character catalog entry or missing revision.');
            ids.add(row.id);
            return { id: row.id, avatar: row.avatar, name: row.name, revision: row.revision };
        });
    };
    const readCharacterGroup = async (): Promise<CharacterGroup | undefined> => {
        if (selection?.kind !== 'group') return undefined;
        const value = await getCharacterResource(`/groups/${encodeURIComponent(selection.id)}`);
        if (!characterObject(value)) throw Error('Invalid or stale selected group snapshot. Reload the conversation.');
        const group = value.group;
        if (characterBytes(value) > 528_384 || value.id !== selection.id || typeof value.revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.revision)
            || !characterObject(group) || !Array.isArray(group.members) || group.members.length > 32 || !group.members.every((member: unknown): member is string => safeId(member) && member.endsWith('.png'))
            || !Array.isArray(group.chats) || group.chats.length > 256 || !group.chats.every((chat: unknown): chat is string => safeId(chat)) || new Set(group.chats).size !== group.chats.length || !group.chats.includes(selection.chatId)) throw Error('Invalid or stale selected group snapshot. Reload the conversation.');
        return { revision: value.revision, members: [...group.members], chats: [...group.chats] };
    };
    const projectCharacterCard = (card: unknown, row: CharacterCatalogRow) => {
        if (!characterObject(card)) throw Error('Invalid character card or changed revision. Reload the extension.');
        const size = characterBytes(card);
        if (size > 4_194_304 || card.id !== row.id || card.avatar !== row.avatar || card.name !== row.name || card.revision !== row.revision || !characterObject(card.raw) || !characterObject(card.data)) throw Error('Invalid character card or changed revision. Reload the extension.');
        // Preserve opaque source fields, without inventing dates, statistics or
        // default chat filenames from the transport envelope.
        const character: Record<string, unknown> = { ...card.raw, ...card.data, data: card.raw.data ?? card.data, name: card.name, avatar: card.avatar, shallow: false };
        if (selection?.kind === 'character' && row.id === selection.id) {
            if (selection.chatId !== undefined) character.chat = selection.chatId;
            else delete character.chat;
        }
        return { character, size };
    };
    let characterState: { listing: CharacterCatalogRow[]; sizes: number[]; total: number; group: CharacterGroup | undefined } | undefined;
    let characterRefresh: Promise<unknown> = Promise.resolve();
    const readCharacters = async (includeScopedScripts = false) => {
        checkSelection();
        const group = selection?.kind === 'group' ? await readCharacterGroup() : undefined;
        checkCurrent();
        const listing = characterCatalog(await getCharacterResource('/characters'));
        const index = selection?.kind === 'character' ? listing.findIndex(row => row.id === selection.id) : undefined;
        if (index === -1) throw Error('Selected character is missing. Reload the conversation.');
        const characters = [], sizes = [];
        let total = 0;
        // Sequential reads bound memory and network load even alongside the other
        // startup adapters. Never expose a partially loaded or changed directory.
        for (const row of listing) {
            const { character, size } = projectCharacterCard(await getCharacterResource(`/characters/${encodeURIComponent(row.id)}`), row);
            total += size;
            if (total > 16_777_216) throw Error('Character snapshot exceeds 16 MiB.');
            characters.push(character);
            sizes.push(size);
        }
        if (JSON.stringify(characterCatalog(await getCharacterResource('/characters'))) !== JSON.stringify(listing)) throw Error('Character catalog changed. Reload the extension.');
        if (group && JSON.stringify(await readCharacterGroup()) !== JSON.stringify(group)) throw Error('Selected group changed. Reload the extension.');
        const scopedScripts = includeScopedScripts && index !== undefined ? projectCharacterRegexScripts(characters[index]) : undefined;
        checkCurrent();
        characterState = { listing, sizes, total, group };
        return { characters, ...(index === undefined ? {} : { characterId: index }), ...(selection?.kind === 'group' ? { groupId: selection.id, groupMembers: group!.members } : {}), ...(selection?.chatId !== undefined ? { chatId: selection.chatId } : {}), ...(scopedScripts === undefined ? {} : { scopedScripts }) };
    };
    const refreshCharacter = async (avatar: string) => {
        checkCurrent();
        if (!characterSnapshot) throw Error('Character snapshot is not loaded. Load the initial catalog before refreshing.');
        const snapshot = await characterSnapshot;
        checkCurrent();
        const state = characterState!;
        const index = state.listing.findIndex(row => row.avatar === avatar);
        if (index < 0) throw Error('Unknown character avatar. Reload the extension.');
        const listing = characterCatalog(await getCharacterResource('/characters'));
        if (listing.length !== state.listing.length || listing.some((row, position) => row.avatar !== state.listing[position].avatar)) throw Error('Character catalog membership or order changed. Reload the extension.');
        const group = state.group ? await readCharacterGroup() : undefined;
        checkCurrent();
        if (JSON.stringify(group) !== JSON.stringify(state.group)) throw Error('Selected group changed. Reload the extension.');
        const row = listing[index];
        const { character, size } = projectCharacterCard(await getCharacterResource(`/characters/${encodeURIComponent(row.id)}`), row);
        const total = state.total - state.sizes[index] + size;
        if (total > 16_777_216) throw Error('Character snapshot exceeds 16 MiB.');
        const scopedScripts = selection?.kind === 'character' && row.id === selection.id ? projectCharacterRegexScripts(character) : undefined;
        if (JSON.stringify(characterCatalog(await getCharacterResource('/characters'))) !== JSON.stringify(listing)) throw Error('Character catalog changed. Reload the extension.');
        if (group && JSON.stringify(await readCharacterGroup()) !== JSON.stringify(group)) throw Error('Selected group changed. Reload the extension.');
        checkCurrent();
        // Frames may have deeply frozen every object previously returned. Commit
        // only after all validation, replacing the private cache rather than it.
        const characters = [...snapshot.characters], sizes = [...state.sizes];
        characters[index] = character;
        sizes[index] = size;
        // A refresh inspects one card. Other slots must keep their previous
        // revisions, even when a newer listing was used to check ordering.
        state.listing[index] = row;
        characterState = { listing: state.listing, sizes, total, group };
        characterSnapshot = Promise.resolve({ ...snapshot, characters });
        regexSnapshot = undefined;
        return { character, ...(scopedScripts === undefined ? {} : { scopedScripts }) };
    };
    const validWorldName = (value: unknown): value is string => safeId(value) && !value.endsWith('.');
    const worldCatalog = (value: unknown): { name: string; bytes: number }[] => {
        const object = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
        if (!object(value) || new TextEncoder().encode(JSON.stringify(value)).length > 131_072 || !Array.isArray(value.books) || value.books.length > 512 || !Array.isArray(value.warnings) || value.warnings.length) throw Error('Invalid, unreadable or oversized World Info catalog.');
        const seen = new Set<string>();
        return value.books.map((row: unknown) => {
            if (!object(row) || !validWorldName(row.name) || seen.has(row.name) || typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > 4_194_304) throw Error('Invalid World Info catalog entry.');
            seen.add(row.name); return { name: row.name, bytes: row.bytes };
        });
    };
    const readWorldSnapshot = async () => {
        const checkCurrent = () => { if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.'); };
        const get = async (path: string) => { checkCurrent(); const value = await api<any>(path, { signal }); checkCurrent(); return value; };
        const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value);
        const bytes = (value: any) => new TextEncoder().encode(JSON.stringify(value)).length;
        const names = (value: any): string[] => {
            if (!Array.isArray(value) || value.length > 512 || value.some(item => !validWorldName(item)) || new Set(value).size !== value.length) throw Error('Invalid or oversized World Info name list.');
            return [...value];
        };
        const [document, listing] = await Promise.all([get('/world-info-settings'), get('/world-info')]);
        if (!object(document) || bytes(document) > 1_048_576 || typeof document.revision !== 'string' || !document.revision || !object(document.settings)) throw Error('Invalid or oversized World Info settings.');
        const books = worldCatalog(listing);
        const bookNames = new Set(books.map(book => book.name));
        const value = document.settings;
        const settings: Record<string, any> = {};
        for (const key of ['world_info_include_names', 'world_info_recursive', 'world_info_case_sensitive', 'world_info_match_whole_words', 'world_info_use_group_scoring', 'world_info_overflow_alert']) {
            if (value[key] === undefined) continue;
            if (typeof value[key] !== 'boolean') throw Error('Invalid World Info settings switch.');
            settings[key] = value[key];
        }
        const ranges: Record<string, number> = { world_info_depth: 1000, world_info_min_activations: 20000, world_info_min_activations_depth_max: 1000, world_info_character_strategy: 2, world_info_max_recursion_steps: 2000 };
        for (const [key, max] of Object.entries(ranges)) {
            if (value[key] === undefined) continue;
            if (!Number.isInteger(value[key]) || value[key] < 0 || value[key] > max) throw Error('Invalid World Info settings range.');
            settings[key] = value[key];
        }
        for (const key of ['world_info_budget', 'world_info_budget_cap']) {
            if (value[key] === undefined) continue;
            if (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] < 0 || value[key] > Number.MAX_SAFE_INTEGER) throw Error('Invalid World Info budget.');
            settings[key] = value[key];
        }
        const info = value.world_info ?? {};
        // Preserve source legacy string/list selection on read without rewriting
        // native settings. Only known binding fields cross into the frame.
        let selected: string[];
        if (typeof info === 'string' || Array.isArray(info)) {
            selected = names(typeof info === 'string' ? [info] : info);
            settings.world_info = {};
        } else {
            if (!object(info)) throw Error('Invalid World Info bindings.');
            selected = names(info.globalSelect ?? []);
            if (!Array.isArray(info.charLore ?? []) || (info.charLore?.length ?? 0) > 512) throw Error('Invalid World Info character bindings.');
            const charLore = (info.charLore ?? []).map((row: any) => {
                if (!object(row) || !safeId(row.name)) throw Error('Invalid World Info character binding.');
                return { name: row.name, extraBooks: names(row.extraBooks) };
            });
            settings.world_info = { ...(Object.hasOwn(info, 'globalSelect') ? { globalSelect: [...selected] } : {}), ...(Object.hasOwn(info, 'charLore') ? { charLore } : {}) };
            for (const row of charLore) if (row.extraBooks.some((name: string) => !bookNames.has(name))) throw Error('Bound World Info book is missing from the catalog.');
        }
        if (selected.some(name => !bookNames.has(name))) throw Error('Selected World Info book is missing from the catalog.');
        const [latestSettings, latestListing] = await Promise.all([get('/world-info-settings'), get('/world-info')]);
        if (latestSettings?.revision !== document.revision || JSON.stringify(worldCatalog(latestListing)) !== JSON.stringify(books)) throw Error('World Info settings or catalog changed. Reload the extension.');
        checkCurrent();
        return { names: books.map(book => book.name), selected, settings };
    };
    let worldSnapshot: Promise<any> | undefined;
    const readExtensionCatalog = async () => {
        const checkCurrent = () => { if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.'); };
        checkCurrent();
        const result = await api<any>('/extensions', { signal });
        checkCurrent();
        if (!Array.isArray(result) || result.length > 512 || new TextEncoder().encode(JSON.stringify(result)).length > 1_048_576) throw Error('Invalid or oversized extension catalog.');
        const ids = new Set<string>();
        const rows = result.map(row => {
            if (!row || typeof row.id !== 'string' || ids.has(row.id)) throw Error('Invalid extension catalog entry.');
            const parts = row.id.split('/');
            const type = parts.length === 1 ? 'system' : parts.length === 2 && ['local', 'global'].includes(parts[0]) ? parts[0] : undefined;
            const name = parts.at(-1);
            if (!type || !safeId(name) || (row.type !== undefined && row.type !== type)) throw Error('Invalid extension catalog identity.');
            ids.add(row.id);
            if (options.extensionStates && typeof row.enabled !== 'boolean') throw Error('Invalid extension state.');
            return { name: type === 'system' ? name! : `third-party/${name}`, type, enabled: row.enabled };
        });
        // Upstream discovery gives a local installation precedence over a global
        // installation with the same third-party name, regardless of input order.
        const local = new Set(rows.filter(row => row.type === 'local').map(row => row.name));
        const selected = ['system', 'local', 'global'].flatMap(type => rows.filter(row => row.type === type && (type !== 'global' || !local.has(row.name))));
        return {
            names: selected.map(row => row.name), types: Object.fromEntries(selected.map(row => [row.name, row.type])),
            ...(options.extensionStates ? { enabled: Object.fromEntries(selected.map(row => [row.name, row.enabled])) } : {}),
        };
    };
    let extensionCatalog: Promise<any> | undefined;
    const projectRegexScripts = (value: unknown) => {
        if (!Array.isArray(value) || value.length > 512) throw Error('Invalid or oversized regex script list.');
        return value.map((script: unknown) => {
            if (!characterObject(script) || typeof script.findRegex !== 'string' || typeof script.replaceString !== 'string' || !Array.isArray(script.placement) || script.placement.some((item: unknown) => typeof item !== 'number' || ![0, 1, 2, 3, 5, 6].includes(item))) throw Error('Invalid regex script.');
            if (script.trimStrings !== undefined && (!Array.isArray(script.trimStrings) || script.trimStrings.some((item: unknown) => typeof item !== 'string'))) throw Error('Invalid regex trim strings.');
            for (const key of ['disabled', 'markdownOnly', 'promptOnly', 'runOnEdit']) if (script[key] !== undefined && typeof script[key] !== 'boolean') throw Error('Invalid regex script switches.');
            for (const key of ['minDepth', 'maxDepth']) {
                const depth = script[key];
                if (depth != null && (typeof depth !== 'number' || !Number.isInteger(depth) || depth < -1 || depth > 10000)) throw Error('Invalid regex script depth.');
            }
            if (script.substituteRegex !== undefined && (typeof script.substituteRegex !== 'number' || ![0, 1, 2].includes(script.substituteRegex))) throw Error('Invalid regex substitution mode.');
            for (const key of ['id', 'scriptName']) if (script[key] !== undefined && typeof script[key] !== 'string') throw Error('Invalid regex script identity.');
            // Project known script fields only. Opaque extension fields, connection
            // metadata and provider settings stay in the parent. Only the global regex
            // revision is exposed below for managed imports and scope revocation.
            const fields = ['id', 'scriptName', 'findRegex', 'replaceString', 'placement', 'disabled', 'markdownOnly', 'promptOnly', 'runOnEdit', 'substituteRegex', 'minDepth', 'maxDepth'];
            return { ...Object.fromEntries(fields.filter(key => Object.hasOwn(script, key)).map(key => {
                const value = script[key];
                return [key, Array.isArray(value) ? [...value] : value];
            })), trimStrings: [...(script.trimStrings ?? [])] };
        });
    };
    const projectCharacterRegexScripts = (character: Record<string, unknown>) => {
        const data = character.data;
        const extensions = characterObject(data) ? data.extensions : undefined;
        const scripts = projectRegexScripts(characterObject(extensions) ? extensions.regex_scripts ?? [] : []);
        if (new TextEncoder().encode(JSON.stringify(scripts)).length > 1_048_576) throw Error('Invalid or oversized character regex scripts.');
        return scripts;
    };
    const readRegexSnapshot = async () => {
        const checkCurrent = () => { if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.'); };
        const get = async (path: string) => { checkCurrent(); const value = await api<any>(path, { signal }); checkCurrent(); return value; };
        const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value);
        const bounded = (value: any) => { if (!object(value) || new TextEncoder().encode(JSON.stringify(value)).length > 1_048_576) throw Error('Invalid or oversized regex snapshot document.'); };
        const names = (value: any) => Array.isArray(value) && value.length <= 512 && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 512);
        const [initial, settings] = await Promise.all([get('/regex-settings'), get('/settings')]);
        bounded(initial);
        const document = initial.settings;
        if (typeof initial.revision !== 'string' || !initial.revision || !object(document) || typeof document.enabled !== 'boolean' || !names(document.characterAllowed) || !object(document.presetAllowed) || Object.keys(document.presetAllowed).length > 32 || Object.entries(document.presetAllowed).some(([key, value]) => !key || key.length > 256 || !names(value))) throw Error('Invalid regex settings or scope grants.');
        const globalScripts = projectRegexScripts(document.scripts);
        const mainApi = settings?.typed?.main_api;
        if (typeof mainApi !== 'string' || mainApi.length > 256) throw Error('Invalid regex API settings response.');
        const kinds: Record<string, string> = { openai: 'chat-completion', context: 'context', instruct: 'instruct', sysprompt: 'sysprompt' };
        const kind = Object.hasOwn(kinds, mainApi) ? kinds[mainApi] : undefined;
        let active: any;
        let presetScripts: any[] = [];
        if (kind) {
            active = await get(`/preset-settings/${kind}`);
            bounded(active);
            if (active.kind !== kind || typeof active.name !== 'string' || active.name.length > 256 || typeof active.revision !== 'string' || !active.revision || !object(active.preset)) throw Error('Invalid active regex preset snapshot.');
            const extensions = active.preset.extensions;
            if (extensions != null && !object(extensions)) throw Error('Invalid preset regex extensions.');
            presetScripts = projectRegexScripts(extensions?.regex_scripts ?? []);
        }
        let scopedScripts: any[] = [];
        if (selection?.kind === 'character') {
            characterSnapshot ??= readCharacters();
            const selected = await characterSnapshot;
            checkCurrent();
            scopedScripts = projectCharacterRegexScripts(selected.characters[selected.characterId]);
        }
        const [latest, latestSettings, latestActive] = await Promise.all([get('/regex-settings'), get('/settings'), ...(kind ? [get(`/preset-settings/${kind}`)] : [])]);
        if (latest?.revision !== initial.revision || latestSettings?.typed?.main_api !== mainApi || (kind && (latestActive?.kind !== kind || latestActive?.revision !== active.revision || latestActive?.name !== active.name))) throw Error('Regex settings, grants or active preset changed. Reload the extension.');
        checkCurrent();
        return { revision: initial.revision, enabled: document.enabled, scripts: globalScripts, characterAllowed: [...document.characterAllowed], presetAllowed: Object.fromEntries(Object.entries(document.presetAllowed).map(([key, value]) => [key, [...value as string[]]])), apiId: kind ? mainApi : null, presetName: kind ? active.name : null, presetScripts, scopedScripts };
    };
    let regexSnapshot: Promise<any> | undefined;
    const readPresetSnapshot = async () => {
        const kinds = ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'];
        const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
        const validName = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && name === name.trim() && new TextEncoder().encode(name).length <= 200 && !/[\\/:*?"<>|\x00-\x1f]/.test(name) && !name.includes('..') && !name.endsWith('.');
        const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value);
        let total = 0;
        const projectionBudget = { nodes: 0 };
        const checkCurrent = () => { if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.'); };
        const get = async (path: string) => { checkCurrent(); const result = await api<any>(path, { signal }); checkCurrent(); return result; };
        const settings = await get('/settings');
        const mainApi = settings?.typed?.main_api;
        if (typeof mainApi !== 'string' || mainApi.length > 256) throw Error('Invalid preset API settings response.');
        const contextGlobalsFor = (settings: any) => Object.fromEntries(['always_force_name2', 'trim_sentences', 'single_line'].map(key => [key, Boolean(settings?.typed?.power_user?.[key])]));
        const contextGlobals = contextGlobalsFor(settings);
        const catalog = (value: any, kind: string) => {
            if (!object(value) || value.kind !== kind || typeof value.activeName !== 'string' || (value.activeName !== '' && !validName(value.activeName)) || typeof value.activeRevision !== 'string' || !value.activeRevision || !Array.isArray(value.presets) || value.presets.length > 128 || !Array.isArray(value.warnings) || value.warnings.length || bytes(value) > 131_072) throw Error('Invalid, unreadable or oversized preset catalog.');
            const names = new Set<string>();
            const presets: { name: string; revision: string; origin: string }[] = value.presets.map((row: any) => {
                if (!object(row) || !validName(row.name) || names.has(row.name) || typeof row.revision !== 'string' || !row.revision || !['user', 'builtin'].includes(row.origin)) throw Error('Invalid preset catalog entry.');
                names.add(row.name); return { name: row.name, revision: row.revision, origin: row.origin };
            });
            return { kind, activeName: value.activeName, activeRevision: value.activeRevision, presets };
        };
        // Catalog and document loads share the same request bound.
        const runJobs = async (jobs: (() => Promise<void>)[]) => {
            let next = 0, stopped = false;
            await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
                while (!stopped && next < jobs.length) {
                    const job = jobs[next++];
                    try { await job(); } catch (error) { stopped = true; throw error; }
                }
            }));
        };
        const catalogs: ReturnType<typeof catalog>[] = [];
        await runJobs(kinds.map((kind, index) => async () => { catalogs[index] = catalog(await get(`/presets/${kind}`), kind); }));
        if (catalogs.reduce((sum, item) => sum + item.presets.length, 0) > 256) throw Error('Preset snapshot exceeds 256 presets.');
        const snapshots = new Map<string, { kind: string; activeName: string; activeRevision: string; settings: any; presets: { name: string; revision: string; preset: any }[] }>();
        const jobs: (() => Promise<void>)[] = [];
        const sanitize = (value: any) => {
            if (!object(value) || bytes(value) > 1_048_576) throw Error('Invalid or oversized preset document.');
            // Count before projection too: filtering must not hide an oversized graph.
            total += bytes(value);
            if (total > 8_388_608) throw Error('Preset snapshot exceeds 8 MiB.');
            return projectPreset(value, projectionBudget);
        };
        for (const item of catalogs) {
            const snapshot = { kind: item.kind, activeName: item.activeName, activeRevision: item.activeRevision, settings: undefined as any, presets: item.presets.map(row => ({ name: row.name, revision: row.revision, preset: undefined as any })) };
            snapshots.set(item.kind, snapshot);
            jobs.push(async () => {
                const active = await get(`/preset-settings/${item.kind}`);
                if (!object(active) || active.kind !== item.kind || active.name !== item.activeName || active.revision !== item.activeRevision) throw Error('Active preset changed. Reload the extension.');
                snapshot.settings = sanitize(active.preset);
            });
            item.presets.forEach((row, index) => jobs.push(async () => {
                const result = await get(`/presets/${item.kind}/${encodeURIComponent(row.name)}`);
                if (!object(result) || result.kind !== item.kind || result.name !== row.name || result.revision !== row.revision || result.origin !== row.origin) throw Error('Preset changed. Reload the extension.');
                snapshot.presets[index].preset = sanitize(result.preset);
            }));
        }
        await runJobs(jobs);
        for (const previous of catalogs) {
            const latest = catalog(await get(`/presets/${previous.kind}`), previous.kind);
            if (JSON.stringify(latest) !== JSON.stringify(previous)) throw Error('Preset catalog or active settings changed. Reload the extension.');
        }
        const latestSettings = await get('/settings');
        if (latestSettings?.typed?.main_api !== mainApi) throw Error('Active API changed. Reload the extension.');
        if (JSON.stringify(contextGlobalsFor(latestSettings)) !== JSON.stringify(contextGlobals)) throw Error('Context global settings changed. Reload the extension.');
        checkCurrent();
        return { mainApi, contextGlobals, catalogs: [...snapshots.values()] };
    };
    let presetSnapshot: Promise<any> | undefined;
    let cleanupSnapshot: Promise<any> | undefined;
    const personaCatalog = (result: any) => {
        if (!result || typeof result.revision !== 'string' || !result.revision || typeof result.username !== 'string' || result.username.length > 65_536 || (result.selectedId !== '' && !safeId(result.selectedId)) || !Array.isArray(result.personas) || result.personas.length > 128) throw Error('Invalid Persona catalog response.');
        const personas = result.personas.map((row: any) => {
            if (!row || !safeId(row.id) || typeof row.name !== 'string') throw Error('Invalid Persona catalog entry.');
            return { id: row.id, name: row.name };
        });
        if (new Set(personas.map((row: any) => row.id)).size !== personas.length || new TextEncoder().encode(JSON.stringify(personas)).length > 1_048_576) throw Error('Invalid or oversized Persona catalog.');
        let powerUser;
        if (options.sourcePersonas) {
            const value = result.powerUser;
            const object = (entry: any) => entry && typeof entry === 'object' && !Array.isArray(entry);
            const invalid = () => { throw Error('Invalid source Persona settings response.'); };
            if (!object(value) || Object.keys(value).some(key => !sourcePersonaFields.includes(key)) || !object(value.personas) || !object(value.persona_descriptions)) invalid();
            if (Object.keys(value.personas).length !== personas.length || personas.some((row: any) => !Object.hasOwn(value.personas, row.id) || String(value.personas[row.id]) !== row.name)) invalid();
            if (Object.keys(value.persona_descriptions).length > 128) invalid();
            for (const descriptor of Object.values(value.persona_descriptions) as any[]) {
                if (!object(descriptor) || Object.keys(descriptor).some(key => !personaDescriptorFields.includes(key))) invalid();
            }
            if (value.default_persona !== null && value.default_persona !== '' && !safeId(value.default_persona) || typeof value.persona_description !== 'string' || typeof value.persona_description_lorebook !== 'string') invalid();
            for (const key of ['persona_description_position', 'persona_description_depth', 'persona_description_role']) if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) invalid();
            if (new TextEncoder().encode(JSON.stringify(value)).length > 4_194_304) throw Error('Source Persona settings exceed 4 MiB.');
            powerUser = value;
        }
        let avatarImage: string | undefined;
        if (options.sourcePersonas && result.avatarImage !== undefined) {
            if (typeof result.avatarImage !== 'string' || result.avatarImage.length > 6 * 1024 * 1024 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(result.avatarImage)) throw Error('Invalid source Persona avatar image.');
            avatarImage = result.avatarImage;
        }
        if (options.sourcePersonas && result.requiresReview !== undefined && typeof result.requiresReview !== 'boolean') throw Error('Invalid source Persona review requirement.');
        personaRevision = result.revision;
        personaIds = new Set(personas.map((row: { id: string }) => row.id));
        return { selectedId: result.selectedId, username: result.username, personas, ...(options.sourcePersonas ? { revision: result.revision } : {}), ...(powerUser ? { powerUser } : {}), ...(avatarImage ? { avatarImage } : {}), ...(options.sourcePersonas && result.requiresReview === true ? { requiresReview: true } : {}) };
    };
    const read = async (operation: unknown, args: unknown) => {
        checkCurrent();
        if (operation === 'authorsNote.init') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            if (!options.initializeAuthorsNote) throw Error('Author\'s Note UI requires a connected client interface.');
            await options.initializeAuthorsNote(signal);
            checkCurrent();
            return null;
        }
        if (operation === 'provider.status') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            const result = await api<any>('/provider-status', { signal });
            checkCurrent();
            if (!result || !['unchecked', 'checking', 'valid', 'failed'].includes(result.state) || result.onlineStatus !== (result.state === 'valid' ? 'Valid' : 'no_connection') || (['valid', 'failed'].includes(result.state) ? !Number.isSafeInteger(result.checkedAt) || result.checkedAt < 0 : result.checkedAt !== null)) throw Error('Invalid native provider status response.');
            return result.onlineStatus as 'Valid' | 'no_connection';
        }
        if (operation === 'history.character.brief') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !('characterId' in args) || !safeId(args.characterId)) throw Error('Invalid extension history arguments.');
            const characterId = args.characterId;
            const result = await api<unknown>(`/characters/${encodeURIComponent(characterId)}/chats/history-brief`, { signal });
            checkCurrent();
            const isBrief = (row: unknown): row is Record<string, unknown> & { file_name: string; file_id: string } =>
                !!row && typeof row === 'object' && !Array.isArray(row) && 'file_name' in row && typeof row.file_name === 'string' && 'file_id' in row && typeof row.file_id === 'string';
            if (!Array.isArray(result) || result.length > 512 || new TextEncoder().encode(JSON.stringify(result)).length > 32 * 1024 * 1024 || !result.every(isBrief)) throw Error('Invalid native character history response.');
            return result;
        }
        if (operation === 'chat.snapshot') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            // Managed browser admissions can publish new rows without replacing the realm.
            const snapshot = await (options.freshChatReads ? readChatSnapshot() : chatSnapshot ??= readChatSnapshot());
            checkCurrent();
            return snapshot;
        }
        if (operation === 'characters.snapshot') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            characterSnapshot ??= readCharacters();
            const snapshot = await characterSnapshot;
            checkCurrent();
            return snapshot;
        }
        if (operation === 'characters.refresh') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            const refresh = characterRefresh.then(async () => {
                checkCurrent();
                const result = await readCharacters(true);
                checkCurrent();
                const snapshot = { ...result };
                delete snapshot.scopedScripts;
                characterSnapshot = Promise.resolve(snapshot);
                regexSnapshot = undefined;
                return result;
            });
            characterRefresh = refresh.then(() => undefined, () => undefined);
            return await refresh;
        }
        if (operation === 'characters.refreshOne') {
            if (!characterObject(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'avatar') || typeof args.avatar !== 'string' || args.avatar.length > 256 || !args.avatar.endsWith('.png') || !safeId(args.avatar.slice(0, -4)) || new TextEncoder().encode(args.avatar.slice(0, -4)).length > 240) throw Error('Invalid extension resource arguments.');
            const avatar = args.avatar;
            const refresh = characterRefresh.then(() => refreshCharacter(avatar));
            // A failed refresh rejects its own caller without poisoning later work
            // or ever replaying a failed/partially validated response.
            characterRefresh = refresh.then(() => undefined, () => undefined);
            return await refresh;
        }
        if (operation === 'groups.snapshot') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            groupSnapshot ??= readGroups();
            const snapshot = await groupSnapshot;
            checkCurrent();
            return snapshot;
        }
        if (operation === 'enums.snapshot') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            enumSnapshot ??= readEnums();
            const snapshot = await enumSnapshot;
            checkCurrent();
            return snapshot;
        }
        if (operation === 'chat.setSendButtonsEnabled') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'enabled') || typeof (args as any).enabled !== 'boolean') throw Error('Invalid extension resource arguments.');
            if (!options.setSendButtonsEnabled || !signal) throw Error('Send button controls require an extension interface opened inside a selected conversation.');
            options.setSendButtonsEnabled((args as { enabled: boolean }).enabled, signal);
            checkCurrent();
            return null;
        }
        if (operation === 'chat.printMessages') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            if (!options.printMessages) throw Error('printMessages requires an extension interface opened inside a selected conversation.');
            await options.printMessages(signal);
            checkCurrent();
            // Completion only. No transcript, identity, credentials or API paths
            // cross into the frame, and the caller cannot choose a different chat.
            return null;
        }
        if (operation === 'chat.reloadCurrentChat') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            if (!selection || !options.reloadCurrentChat) throw Error('reloadCurrentChat (an extension interface opened inside a selected conversation is not bound)');
            await options.reloadCurrentChat(signal);
            checkCurrent();
            chatSnapshot = undefined;
            return null;
        }
        if (operation === 'office.probe') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            if (!options.officeProbe) throw Error('Office conversion requires the server plugin bridge.');
            const result = await options.officeProbe();
            checkCurrent();
            if (!result || typeof result.ok !== 'boolean') throw Error('Invalid Office probe response.');
            return { ok: result.ok };
        }
        if (operation === 'office.parse') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'data')) throw Error('Invalid extension resource arguments.');
            const data = (args as Record<string, unknown>).data;
            if (typeof data !== 'string') throw Error('Invalid extension resource arguments.');
            if (!options.officeParse) throw Error('Office conversion requires the server plugin bridge.');
            const result = await options.officeParse(data);
            checkCurrent();
            if (!result || typeof result.ok !== 'boolean' || result.ok && typeof result.text !== 'string') throw Error('Invalid Office parse response.');
            return result;
        }
        if (operation === 'script.cleanupSettings') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            cleanupSnapshot ??= (async () => {
                const result = await api<any>('/settings', { signal });
                checkCurrent();
                const settings = result?.typed;
                if (!settings || typeof settings.main_api !== 'string' || settings.main_api.length > 256) throw Error('Invalid cleanup API settings.');
                const power = settings.power_user ?? {};
                if (!power || typeof power !== 'object' || Array.isArray(power)) throw Error('Invalid cleanup settings.');
                const visible: Record<string, unknown> = { mainApi: settings.main_api };
                for (const key of ['collapse_newlines', 'trim_sentences', 'auto_fix_generated_markdown', 'allow_name1_display', 'allow_name2_display', 'trim_spaces', 'custom_stopping_strings_macro']) {
                    if (power[key] === undefined) continue;
                    if (typeof power[key] !== 'boolean') throw Error('Invalid cleanup settings switch.');
                    visible[key === 'custom_stopping_strings_macro' ? 'customStoppingStringsMacro' : key] = power[key];
                }
                if (power.single_line !== undefined) {
                    if (typeof power.single_line !== 'boolean') throw Error('Invalid cleanup single-line setting.');
                    visible.single_line = power.single_line;
                }
                const textApi = ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'].includes(settings.main_api);
                if (textApi) {
                    visible.instruct = { enabled: false, wrap: true, macro: true, sequences_as_stop_strings: true, input_sequence: '### Instruction:', output_sequence: '### Response:' };
                    visible.context = { names_as_stop_strings: true, use_stop_strings: true, chat_start: '***', example_separator: '***' };
                }
                if (power.instruct !== undefined) {
                    if (!power.instruct || typeof power.instruct !== 'object' || Array.isArray(power.instruct)) throw Error('Invalid cleanup instruct settings.');
                    const instruct: Record<string, string | boolean> = { ...visible.instruct as Record<string, string | boolean> };
                    for (const key of ['enabled', 'wrap', 'macro', 'sequences_as_stop_strings', 'stop_sequence', 'input_sequence', 'output_sequence', 'first_output_sequence', 'last_output_sequence', 'system_sequence', 'last_system_sequence']) {
                        const value = power.instruct[key];
                        if (value === undefined) continue;
                        if (['enabled', 'wrap', 'macro', 'sequences_as_stop_strings'].includes(key) ? typeof value !== 'boolean' : typeof value !== 'string' || new TextEncoder().encode(value).length > 65_536) throw Error('Invalid or oversized cleanup instruct setting.');
                        instruct[key] = value;
                    }
                    visible.instruct = instruct;
                }
                if (power.context !== undefined) {
                    if (!power.context || typeof power.context !== 'object' || Array.isArray(power.context)) throw Error('Invalid example context settings.');
                    const context: Record<string, string | boolean> = { ...visible.context as Record<string, string | boolean> };
                    for (const key of ['names_as_stop_strings', 'use_stop_strings', 'chat_start', 'example_separator']) {
                        const value = power.context[key];
                        if (value === undefined) continue;
                        if (['names_as_stop_strings', 'use_stop_strings'].includes(key) ? typeof value !== 'boolean' : typeof value !== 'string' || new TextEncoder().encode(value).length > 65_536) throw Error('Invalid or oversized cleanup context setting.');
                        context[key] = value;
                    }
                    if (Object.keys(context).length) visible.context = context;
                    if (context.example_separator !== undefined) visible.exampleSeparator = context.example_separator;
                }
                if (power.user_prompt_bias !== undefined) {
                    if (typeof power.user_prompt_bias !== 'string' || new TextEncoder().encode(power.user_prompt_bias).length > 65_536) throw Error('Invalid or oversized cleanup prompt bias.');
                    visible.hasUserPromptBias = power.user_prompt_bias.length > 0;
                }
                if (power.custom_stopping_strings !== undefined) {
                    const strings = power.custom_stopping_strings;
                    if (typeof strings !== 'string' || new TextEncoder().encode(strings).length > 65_536) throw Error('Invalid or oversized custom stopping strings.');
                    visible.customStoppingStrings = strings;
                }
                return visible;
            })();
            const snapshot = await cleanupSnapshot;
            checkCurrent();
            return snapshot;
        }
        if (operation === 'worldInfo.names') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            const listing = await api<unknown>('/world-info', { signal });
            checkCurrent();
            return worldCatalog(listing).map(book => book.name);
        }
        if (operation === 'worldInfo.snapshot' || operation === 'extensions.catalog') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            const snapshot = await (operation === 'worldInfo.snapshot' ? worldSnapshot ??= readWorldSnapshot() : extensionCatalog ??= readExtensionCatalog());
            if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.');
            return snapshot;
        }
        if (operation === 'regex.snapshot') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            regexSnapshot ??= readRegexSnapshot();
            const snapshot = await regexSnapshot;
            if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.');
            return snapshot;
        }
        if (operation === 'presets.default') {
            const kinds = ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'];
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 2 || !Object.hasOwn(args, 'kind') || !Object.hasOwn(args, 'name')) throw Error('Invalid default preset arguments.');
            const { kind, name } = args as { kind: unknown; name: unknown };
            if (typeof kind !== 'string' || !kinds.includes(kind) || typeof name !== 'string' || !name || name !== name.trim() || new TextEncoder().encode(name).length > 200
                || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.includes('..') || name.endsWith('.')) throw Error('Invalid default preset arguments.');
            checkCurrent();
            const result = await api<any>(`/presets/${kind}/${encodeURIComponent(name)}/default`, { signal });
            checkCurrent();
            if (!result || typeof result !== 'object' || typeof result.isDefault !== 'boolean' || !result.preset || typeof result.preset !== 'object' || Array.isArray(result.preset)
                || new TextEncoder().encode(JSON.stringify(result)).length > 1_048_576 || (!result.isDefault && Object.keys(result.preset).length)) throw Error('Invalid or oversized default preset response.');
            return { isDefault: result.isDefault, preset: projectPreset(result.preset, { nodes: 0 }) };
        }
        if (operation === 'presets.snapshot') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            // A failed/uncertain initialization stays failed; no silent retry or
            // subsequent read can publish a mixture from another native revision.
            presetSnapshot ??= readPresetSnapshot();
            const snapshot = await presetSnapshot;
            if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.');
            return snapshot;
        }
        if (operation === 'personas.read' || operation === 'reasoning.settings' || operation === 'user.identity' || operation === 'openai.settings') {
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw Error('Invalid extension resource arguments.');
            if (operation === 'user.identity') {
                const result = await api<any>('/session', { signal });
                checkCurrent();
                if (!result || result.authenticated !== true || !safeId(result.handle) || typeof result.accountsEnabled !== 'boolean' || typeof result.admin !== 'boolean') throw Error('Invalid authenticated identity response. Update the server and reload the extension.');
                return { handle: result.handle, accountsEnabled: result.accountsEnabled, admin: result.admin };
            }
            if (operation === 'personas.read') {
                if (selecting) throw Error('Persona selection is pending.');
                personaReads++;
                try {
                    const result = await api('/personas', { signal });
                    checkCurrent();
                    return personaCatalog(result);
                } finally { personaReads--; }
            }
            const result = await api<any>('/settings', { signal });
            checkCurrent();
            const settings = result?.typed;
            if (!settings || typeof settings !== 'object') throw Error('Invalid reasoning settings response.');
            if (operation === 'openai.settings') {
                const oai = settings.oai_settings;
                if (!oai || typeof oai.chat_completion_source !== 'string' || oai.chat_completion_source.length > 256) throw Error('Invalid Chat Completion settings response.');
                const visible: Record<string, unknown> = { chat_completion_source: oai.chat_completion_source, show_thoughts: Boolean(oai.show_thoughts) };
                if (Object.hasOwn(oai, 'preset_settings_openai')) {
                    if (typeof oai.preset_settings_openai !== 'string' || oai.preset_settings_openai.length > 512 || oai.preset_settings_openai.includes('\0')) throw Error('Invalid Chat Completion preset identity.');
                    visible.preset_settings_openai = oai.preset_settings_openai;
                }
                const fields = 'openai_model claude_model openrouter_model ai21_model google_model vertexai_model mistralai_model custom_model cohere_model perplexity_model groq_model electronhub_model chutes_model nanogpt_model deepseek_model aimlapi_model xai_model pollinations_model moonshot_model fireworks_model cometapi_model azure_openai_model zai_model siliconflow_model workers_ai_model minimax_model'.split(' ');
                for (const key of fields) {
                    if (oai[key] === undefined) continue;
                    if (typeof oai[key] !== 'string' || oai[key].length > 8192) throw Error('Invalid or oversized Chat Completion model identifier.');
                    visible[key] = oai[key];
                }
                for (const key of ['openai_max_context', 'openai_max_tokens']) {
                    if (oai[key] === undefined) continue;
                    if (!Number.isSafeInteger(oai[key]) || oai[key] < (key === 'openai_max_context' ? 1 : 0)) throw Error('Invalid Chat Completion token limit.');
                    visible[key] = oai[key];
                }
                if (oai.tool_call_recurse_limit !== undefined) {
                    if (!Number.isSafeInteger(oai.tool_call_recurse_limit) || oai.tool_call_recurse_limit < 1 || oai.tool_call_recurse_limit > 50) throw Error('Invalid Chat Completion tool recursion limit.');
                    visible.tool_call_recurse_limit = oai.tool_call_recurse_limit;
                }
                // The installed Helper synchronously converts these in-use aliases,
                // prompts and public extensions. Never copy the surrounding settings.
                for (const key of 'n stream_openai temp_openai freq_pen_openai pres_pen_openai top_p_openai repetition_penalty_openai min_p_openai top_k_openai top_a_openai seed squash_system_messages reasoning_effort request_images function_calling tool_call_recurse_limit enable_web_search image_inlining inline_image_quality video_inlining names_behavior wrap_in_quotes prompts prompt_order extensions'.split(' ')) {
                    if (Object.hasOwn(oai, key)) visible[key] = oai[key];
                }
                if (Object.hasOwn(oai, 'custom_prompt_post_processing')) visible.custom_prompt_post_processing = oai.custom_prompt_post_processing;
                if (Array.isArray(oai.model_list)) visible.model_list = oai.model_list.map((item: any) => ({ id: item?.id,
                    ...(typeof item?.tools === 'boolean' ? { tools: item.tools } : {}),
                    ...(typeof item?.supports_tools === 'boolean' ? { supports_tools: item.supports_tools } : {}),
                    ...Object.fromEntries(['supported_parameters', 'features', 'supported_features'].filter(key => Array.isArray(item?.[key]))
                        .map(key => [key, item[key].filter((value: unknown) => typeof value === 'string')])),
                    ...(typeof item?.capabilities?.function_calling === 'boolean' ? { capabilities: { function_calling: item.capabilities.function_calling } } : {}),
                    ...(typeof item?.metadata?.function_call === 'boolean' ? { metadata: { function_call: item.metadata.function_call } } : {}),
                    ...(Array.isArray(item?.properties) ? { properties: item.properties.filter((property: any) => property?.property_id === 'function_calling' && typeof property.value === 'string')
                        .map((property: any) => ({ property_id: 'function_calling', value: property.value })) } : {}) }));
                if (new TextEncoder().encode(JSON.stringify(visible)).length > 1_048_576) throw Error('Active Chat Completion preset snapshot exceeds 1 MiB.');
                return projectPreset(visible, { nodes: 0 });
            }
            // Only parsing switches, template name and bounded formatting strings;
            // never provider credentials or the surrounding settings object.
            const kind = (value: any, optional = false) => {
                if (value === undefined && optional) return '';
                if (typeof value !== 'string' || value.length > 256) throw Error('Invalid or oversized reasoning settings identifier.');
                return value;
            };
            const reasoning = settings.power_user?.reasoning;
            const delimiter = (key: 'prefix' | 'suffix' | 'separator', fallback: string) => {
                const value = reasoning?.[key] ?? fallback;
                if (typeof value !== 'string' || value.length > 65_536) throw Error('Invalid or oversized reasoning delimiter.');
                return value;
            };
            const snapshot = {
                mainApi: kind(settings.main_api),
                source: kind(settings.oai_settings?.chat_completion_source, true),
                showThoughts: settings.oai_settings?.show_thoughts === true,
                textGenType: kind(settings.textgenerationwebui_settings?.type, true),
                reasoning: { name: kind(reasoning?.name ?? 'Think XML'), auto_parse: reasoning?.auto_parse === true,
                    auto_expand: reasoning?.auto_expand === true, show_hidden: reasoning?.show_hidden === true,
                    prefix: delimiter('prefix', '<think>'), suffix: delimiter('suffix', '</think>'), separator: delimiter('separator', '\n') },
                trimSpaces: settings.power_user?.trim_spaces === undefined ? true : Boolean(settings.power_user.trim_spaces),
                streamFadeIn: settings.power_user?.stream_fade_in === true,
            };
            const catalog = await api<any>('/presets/reasoning', { signal });
            checkCurrent();
            if (!catalog || catalog.kind !== 'reasoning' || !Array.isArray(catalog.presets) || catalog.presets.length > 512
                || !Array.isArray(catalog.warnings) || catalog.warnings.length
                || new TextEncoder().encode(JSON.stringify(catalog)).length > 4_194_304
                || catalog.presets.some((preset: any) => !safeId(preset?.name))) throw Error('Invalid or oversized reasoning template catalog. Inspect presets and reload.');
            // Source settings load filenames in ordinal order, not locale order.
            return { ...snapshot, templates: catalog.presets.map((preset: any) => preset.name as string).sort() };
        }
        if (operation === 'personas.select') {
            if (!options.allowPersonaSelection) throw Error('Persona selection is read-only in this extension host.');
            if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'id') || !safeId((args as any).id)) throw Error('Invalid Persona selection arguments.');
            if (!personaRevision || selecting || personaReads || selectionFailed) throw Error('Persona selection is unavailable. Reload the extension before continuing.');
            if (!personaIds.has((args as any).id)) throw Error('Persona not found in the inspected catalog.');
            selecting = true;
            try {
                const result = await api(`/personas/${encodeURIComponent((args as any).id)}/select`, { method: 'POST', body: JSON.stringify({ expectedRevision: personaRevision }), signal });
                checkCurrent();
                const value = personaCatalog(result);
                if (value.requiresReview) selectionFailed = true;
                if (options.sourcePersonas && selection?.chatId !== undefined && !value.requiresReview) {
                    const metadata = (result as any).chatMetadata;
                    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || new TextEncoder().encode(JSON.stringify(metadata)).length > 8_388_608) throw Error('Invalid or oversized Persona chat metadata. Inspect state before another action.');
                    return { ...value, chatMetadata: metadata };
                }
                return value;
            } catch (cause) { selectionFailed = true; throw cause; } finally { selecting = false; }
        }
        if (operation !== 'worldInfo.load') throw Error('Unsupported extension resource operation.');
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'name')) throw Error('Invalid extension resource arguments.');
        const { name } = args as { name?: unknown };
        if (!safeId(name)) throw Error('Invalid World Info name.');
        const result = await api<{ book: unknown }>(`/world-info/${encodeURIComponent(name)}`, { signal });
        if (signal?.aborted || (options.isCurrent && !options.isCurrent())) throw Error('Extension session was replaced or aborted. Reload before continuing.');
        if (!result?.book || typeof result.book !== 'object' || Array.isArray(result.book)) throw Error('Invalid World Info response.');
        if (new TextEncoder().encode(JSON.stringify(result.book)).length > 4_194_304) throw Error('World Info response exceeds 4 MiB.');
        return result.book;
    };
    // Only the host can bind a navigation request to the last inspected slot.
    return Object.assign(read, {
        characterAt(index: number) {
            checkCurrent();
            return characterState?.listing[index];
        },
        groupRevision(id: string) {
            checkCurrent();
            return groupRevisions?.get(id);
        },
    });
}

// Parent-only observation. Polling reads local backend state; it never triggers
// a remote provider check. Abort disposes both the timer and in-flight read.
export function observeExtensionProviderStatus(read: (operation: string, args: object) => Promise<any>, publish: (value: 'Valid' | 'no_connection') => void, signal: AbortSignal) {
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => { stopped = true; clearTimeout(timer); signal.removeEventListener('abort', stop); };
    if (signal.aborted) return stop;
    signal.addEventListener('abort', stop, { once: true });
    const poll = async () => {
        if (stopped || signal.aborted) return;
        let status: 'Valid' | 'no_connection' = 'no_connection';
        try { const value = await read('provider.status', {}); if (value === 'Valid' || value === 'no_connection') status = value; } catch { /* An unavailable backend cannot retain a connected observation. */ }
        if (stopped || signal.aborted) return;
        publish(status);
        timer = setTimeout(() => { void poll(); }, 5000);
    };
    void poll();
    return stop;
}
