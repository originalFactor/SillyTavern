import Fuse from 'fuse.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { activePreset, listPresets, prepareSourceSystemPromptActivation } from './presets.js';

/** Unlike /instruct, disabled /sysprompt requires forceGet even for selection. */
export async function selectNativeSlashSystemPrompt(host: NativeHelperHost, name: string, quiet: boolean, forceGet: boolean): Promise<string> {
    host.assertActive();
    const session = host.session();
    const current = activePreset(session, 'sysprompt');
    if (!current.preset.enabled && !forceGet) return '';
    if (!name) return current.name;
    const names = listPresets(session, 'sysprompt').presets.map(preset => preset.name);
    const selected = names.find(candidate => candidate.toLowerCase() === name.toLowerCase()) ?? new Fuse(names).search(name)[0]?.item;
    if (selected === undefined) {
        if (!quiet) host.diagnostic('System prompt template not found.');
        return '';
    }
    const activate = prepareSourceSystemPromptActivation(session, selected);
    if (host.flushSettings) await host.flushSettings();
    host.assertActive();
    if (host.session() !== session) throw Error('Slash system prompt owner changed while selection was pending.');
    activate();
    if (!quiet) host.diagnostic(`System prompt template selected: ${selected}`);
    return selected;
}
