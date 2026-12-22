import Fuse from 'fuse.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { activePreset, listPresets, prepareSourceInstructPresetActivation } from './presets.js';

/** Source /instruct: explicit selection enables the mode; a query never does. */
export async function selectNativeSlashInstruct(host: NativeHelperHost, name: string, quiet: boolean, forceGet: boolean): Promise<string> {
    host.assertActive();
    const session = host.session();
    const current = activePreset(session, 'instruct');
    if (!name) return current.preset.enabled || forceGet ? current.name : '';
    const catalog = listPresets(session, 'instruct');
    const selected = new Fuse(catalog.presets.map(preset => preset.name)).search(name)[0]?.item;
    if (selected === undefined) {
        if (!quiet) host.diagnostic('Instruct template not found.');
        return '';
    }
    if (selected === current.name && current.preset.enabled) return selected;
    const activate = prepareSourceInstructPresetActivation(session, selected);
    if (host.flushSettings) await host.flushSettings();
    host.assertActive();
    if (host.session() !== session) throw Error('Slash instruct owner changed while selection was pending.');
    activate();
    if (!quiet) host.diagnostic(`Instruct template selected: ${selected}`);
    return selected;
}
