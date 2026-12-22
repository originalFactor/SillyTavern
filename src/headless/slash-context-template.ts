import Fuse from 'fuse.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { listPresets, prepareSourceContextPresetActivation } from './presets.js';

/** Source /context selection, without DOM controls or chat/provider authority. */
export async function selectNativeSlashContext(host: NativeHelperHost, name: string, quiet: boolean): Promise<string> {
    host.assertActive();
    const session = host.session();
    const catalog = listPresets(session, 'context');
    if (!name) return catalog.activeName;

    // Unlike /preset, the source command has no trimmed exact-match shortcut.
    const selected = new Fuse(catalog.presets.map(preset => preset.name)).search(name)[0]?.item;
    if (selected === undefined) {
        if (!quiet) host.diagnostic('Context template not found.');
        return '';
    }
    if (selected === catalog.activeName) return selected;

    const activate = prepareSourceContextPresetActivation(session, selected);
    if (host.flushSettings) await host.flushSettings();
    host.assertActive();
    if (host.session() !== session) throw Error('Slash context owner changed while selection was pending.');
    // Prepared source context/Instruct revisions are checked synchronously
    // against fresh state immediately before one settings publication.
    activate();
    if (!quiet) host.diagnostic(`Context template selected: ${selected}`);
    return selected;
}
