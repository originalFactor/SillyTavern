import Fuse from 'fuse.js';
import { ApiError } from './contract.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { getGroup, saveGroup } from './group-management.js';
import { listCharacters, readCharacterSync, type HeadlessSession } from './session.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

type GroupDescriptor = {
    [key: string]: unknown;
    members: string[];
    disabled_members: string[];
    chats: string[];
    chat_id: string | null;
};
type GroupSnapshot = { id: string; revision: string; group: GroupDescriptor };
type GroupMember = { id: string; index: number; avatar: string; name: string | undefined; revision: string };

async function readGroupSnapshot(session: HeadlessSession, groupId: string, assertActive: () => void): Promise<GroupSnapshot | undefined> {
    try {
        const snapshot = await getGroup(session, groupId) as GroupSnapshot;
        assertActive();
        return snapshot;
    } catch (error) {
        assertActive();
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
    }
}


/** Resolve a group member using source-compatible index parsing and fuzzy lookup. */
export function resolveNativeGroupMember(group: GroupDescriptor, catalog: Array<{ id: string; avatar: string; name: string; revision: string }>, search: string): GroupMember | undefined {
    const index = Number.parseInt(search);
    if (Number.isNaN(index)) {
        const members = group.members.map(avatar => {
            const index = catalog.findIndex(candidate => candidate.avatar === avatar);
            const character = catalog[index];
            return { id: character?.id ?? '', avatar, name: character?.name, index, revision: character?.revision ?? '' };
        });
        const match = new Fuse(members, { keys: ['avatar', 'name'] }).search(search)[0]?.item;
        if (match && match.id) return match;
        return undefined;
    }

    const avatar = group.members[index];
    if (avatar === undefined) return undefined;
    const character = catalog.find(candidate => candidate.avatar === avatar);
    if (!character) return undefined;
    return { id: character.id, index, avatar, name: character.name, revision: character.revision };
}

export async function runNativeGroupMemberAction(options: {
    host: NativeHelperHost;
    session: HeadlessSession;
    groupId: string | undefined;
    chatId: string | undefined;
    action: 'add' | 'remove' | 'enable' | 'disable' | 'up' | 'down';
    search: string;
    assertActive(): void;
}): Promise<string> {
    const { host, session, groupId, chatId, action } = options;
    const assertActive = () => {
        host.assertActive();
        options.assertActive();
        if (host.session() !== session) throw Error('Slash command owner session changed.');
    };
    assertActive();
    if (!groupId) {
        host.diagnostic(action === 'add' ? 'Cannot run /memberadd command outside of a group chat.' : action === 'remove' ? 'Cannot run /member-remove command outside of a group chat.' : `Cannot run /member-${action} outside of a group chat.`);
        return '';
    }
    const search = options.search.trim();
    if (!search) {
        host.diagnostic(action === 'add' ? 'No argument provided for /memberadd command.' : 'No group member provided.');
        return '';
    }

    // getGroup captures descriptor bytes synchronously. Start lookup in the same
    // turn, before awaiting either snapshot, so a rename cannot rebind the input.
    const [inspected, character, catalog] = await Promise.all([
        readGroupSnapshot(session, groupId, assertActive),
        action === 'add' ? findNativeSlashCharacter({ ...host, assertActive }, search, false) : undefined,
        action === 'add' ? undefined : listCharacters(session),
    ]);
    assertActive();
    if (!inspected) {
        host.diagnostic('No group found for selected group ID.');
        return '';
    }
    if (action === 'add' && !character) {
        host.diagnostic(`No character found for argument ${search}`);
        return '';
    }
    const groupMember = action === 'add' ? undefined : resolveNativeGroupMember(inspected.group, catalog!, search);
    const member = character ?? groupMember;
    if (!member) {
        const index = Number.parseInt(search);
        host.diagnostic(`No group member found using ${Number.isNaN(index) ? 'string' : 'id'} ${search}`);
        return '';
    }
    const target = character ?? member;

    // Recheck the captured revision even for no-ops before publishing the event.
    const current = await readGroupSnapshot(session, groupId, assertActive);
    assertActive();
    if (!current) {
        host.diagnostic('No group found for selected group ID.');
        return '';
    }
    if (current.revision !== inspected.revision) throw new ApiError(409, 'conflict', 'Group changed while resolving its member. Reload before retrying.');

    let updatedGroup: GroupDescriptor | undefined;
    if (action === 'add') {
        if (!current.group.members.includes(member.avatar)) {
            updatedGroup = { ...current.group, members: [...current.group.members, member.avatar], date_last_chat: Date.now() };
        }
    } else if (action === 'remove') {
        const members = [...current.group.members];
        members.splice(members.indexOf(member.avatar), 1);
        updatedGroup = { ...current.group, members };
    } else if (action === 'enable') {
        const disabledIndex = current.group.disabled_members.indexOf(member.avatar);
        if (disabledIndex !== -1) {
            const disabledMembers = [...current.group.disabled_members];
            disabledMembers.splice(disabledIndex, 1);
            updatedGroup = { ...current.group, disabled_members: disabledMembers };
        }
    } else if (action === 'disable') {
        if (!current.group.disabled_members.includes(member.avatar)) {
            updatedGroup = { ...current.group, disabled_members: [...current.group.disabled_members, member.avatar] };
        }
    } else {
        // Source UI actions resolve an avatar, then reorder its first occurrence.
        const memberIndex = current.group.members.indexOf(member.avatar);
        const neighborIndex = memberIndex + (action === 'up' ? -1 : 1);
        if (neighborIndex >= 0 && neighborIndex < current.group.members.length) {
            const members = [...current.group.members];
            [members[memberIndex], members[neighborIndex]] = [members[neighborIndex], members[memberIndex]];
            updatedGroup = { ...current.group, members };
        }
    }

    const assertPublication = () => {
        assertActive();
        // Keep the captured avatar/card identity; never rerun the textual lookup.
        const character = readCharacterSync(session, target.id);
        if (character.revision !== target.revision) throw new ApiError(409, 'conflict', 'Character changed while resolving its group membership. Reload before retrying.');
        // Group generations are fenced by every attached, legacy and selected chat,
        // including admissions owned by another group sharing the same transcript.
        assertCharacterIdle(session.handle, current.id, session.directories, 'group');
        const chatIds = new Set<string>(current.group.chats);
        if (current.group.chat_id) chatIds.add(current.group.chat_id);
        if (chatId) chatIds.add(chatId);
        for (const attachedChatId of chatIds) {
            assertChatIdle(session.handle, current.id, attachedChatId, session.directories, 'group');
        }
        assertActive();
    };

    if (updatedGroup) {
        const publish = () => {
            assertPublication();
            saveGroup(session, {
                groupId: current.id,
                group: updatedGroup,
                expectedRevision: inspected.revision,
                create: false,
            });
        };
        if (host.publishNativeEffect) host.publishNativeEffect(publish);
        else publish();
    } else {
        assertPublication();
        if (action === 'add') host.diagnostic(`${member.name} is already a member of this group.`);
    }

    assertActive();
    if (action !== 'add') await host.emit('group_updated', []);
    assertActive();
    return action === 'add' && updatedGroup ? member.name ?? '' : '';
}
