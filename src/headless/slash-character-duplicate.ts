import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeSlashArguments } from './slash-runtime/index.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { readCharacterAvatar } from './tavern-helper-avatars.js';
import { duplicateCharacter } from './character-management.js';

/** Copy the inspected source PNG without re-encoding card metadata or implicitly opening a chat. */
export async function duplicateNativeSlashCharacter(host: NativeHelperHost, args: NativeSlashArguments, signal: AbortSignal): Promise<string> {
    host.assertActive();
    for (const key of ['char', 'select']) {
        if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(`${key} must be text, not a closure or array.`);
    }
    const select = ['on', 'true', '1'].includes(String(args.select).trim().toLowerCase());
    const navigation = select ? host.prepareCharacterSelection?.(signal) : undefined;
    if (select && !navigation) {
        throw Error('/char-duplicate select=true requires a managed character-selection lifecycle.');
    }
    const selected = host.selection().characterId;
    if (!args.char && !selected) {
        host.diagnostic('No character selected and no char argument provided.');
        return '';
    }
    const target = await findNativeSlashCharacter(host, args.char as string || `${selected}.png`);
    host.assertActive();
    if (!target) {
        host.diagnostic(`Character "${args.char}" not found.`);
        return '';
    }
    const session = host.session();
    const source = await readCharacterAvatar(session, target.id);
    host.assertActive();
    const saved = duplicateCharacter(session, source, () => { host.assertActive(); navigation?.check(); });
    host.assertActive();
    await host.emit('character_duplicated', [{ oldAvatar: source.fileName, newAvatar: saved.avatar }]);
    host.assertActive();
    if (navigation) await navigation.open(saved.avatar, source.revision);
    host.diagnostic('Character duplicated.');
    return saved.avatar;
}
