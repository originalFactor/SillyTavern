import { listGroups } from './group-management.js';
import { readCharacterSync, readSettings, type HeadlessSession } from './session.js';
import { listSourceGallery } from './tavern-helper-files.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

/** Both Slash hosts resolve folders from the admitted selection, not a browser path. */
export async function readSelectedGallery(session: HeadlessSession, selection: HelperSelection, character: unknown, group: unknown, active: () => void) {
    active();
    const gallery = readSettings(session.directories).extension_settings?.gallery;
    let folder = character;
    if (folder == null && group) {
        const groups = await listGroups(session);
        active();
        folder = groups.find(item => item.group?.name === group)?.id;
    }
    folder ??= selection.groupId;
    if (!character && !group && !selection.groupId && selection.characterId) {
        const card = readCharacterSync(session, selection.characterId);
        folder = gallery?.folders?.[card.avatar] ?? card.name;
    }
    return listSourceGallery(session, folder, gallery?.sort);
}
