import { listCharacters, readSettings } from './session.js';
import { getGroup } from './group-management.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

/** Source findChar preference: selected character or ordered group members, then the catalog. */
export async function findNativeSlashCharacter(host: NativeHelperHost, name: string, preferCurrent = true, tags?: string[]) {
    host.assertActive();
    const session = host.session();
    const catalog = await listCharacters(session);
    let characters = catalog;
    host.assertActive();
    if (tags?.length) {
        const settings = readSettings(session.directories);
        const definitions = Array.isArray(settings.tags) ? settings.tags : [];
        const tagMap = settings.tag_map && typeof settings.tag_map === 'object' ? settings.tag_map : {};
        characters = characters.filter(character => {
            const assigned = Array.isArray(tagMap[character.avatar]) ? tagMap[character.avatar] : [];
            return tags.every(name => definitions.some((tag: Record<string, unknown>) => tag && tag.name === name && assigned.includes(tag.id)));
        });
    }
    const indexed = (character: typeof catalog[number] | undefined) => character && Object.assign(character, { index: catalog.indexOf(character) });
    const matches = (character: typeof characters[number]) => !name || character.avatar === name
        || character.name.localeCompare(name, undefined, { sensitivity: 'base' }) === 0;
    const selection = host.selection();
    let selected = preferCurrent && !selection.groupId ? characters.find(character => character.id === selection.characterId && matches(character)) : undefined;
    if (preferCurrent && selection.groupId) {
        const { group } = await getGroup(session, selection.groupId);
        host.assertActive();
        selected = undefined;
        for (const member of group.members) {
            const character = characters.find(character => character.avatar === member);
            if (!character || !matches(character)) continue;
            if (selected) {
                host.diagnostic('Multiple characters found for the given conditions; using the first source-ordered match.');
                break;
            }
            selected = character;
        }
    }
    if (selected) return indexed(selected);
    const avatar = name ? characters.find(character => character.avatar === name || !name.endsWith('.png') && character.avatar === name + '.png') : undefined;
    if (avatar) return indexed(avatar);
    const matching = characters.filter(matches);
    if (matching.length > 1) host.diagnostic('Multiple characters found for the given conditions; using the first source-ordered match.');
    return indexed(matching[0]);
}
