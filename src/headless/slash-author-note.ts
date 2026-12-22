import { ApiError } from './contract.js';
import { prepareNativeChatMetadataBinding } from './tavern-helper-chat-api.js';
import { readSettings } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

type NoteMetadata = Record<string, unknown>;
type NoteOperation = 'text' | 'depth' | 'frequency' | 'position' | 'role';

const POSITION_VALUES: Record<string, number> = {
    after: 0,
    scenario: 0,
    chat: 1,
    before_scenario: 2,
    before: 2,
};
const ROLE_VALUES: Record<string, number> = { system: 0, user: 1, assistant: 2 };

function currentValue(operation: NoteOperation, metadata: NoteMetadata): string {
    switch (operation) {
        case 'text': return metadata.note_prompt == null ? '' : String(metadata.note_prompt);
        case 'depth': return String(metadata.note_depth ?? '');
        case 'frequency': return String(metadata.note_interval ?? '');
        case 'position': return Object.keys(POSITION_VALUES).find(key => POSITION_VALUES[key] == metadata.note_position) ?? '';
        case 'role': return Object.keys(ROLE_VALUES).find(key => ROLE_VALUES[key] == metadata.note_role) ?? '';
    }
}

/** Source-compatible Author's Note commands, backed by the selected chat metadata. */
export function executeNativeAuthorNote(host: NativeHelperHost, operation: NoteOperation, value: unknown): string {
    host.assertActive();
    if (value !== undefined && typeof value !== 'string') throw new ApiError(400, 'validation', 'Author\'s Note commands require text, not closures or arrays.');
    // Inspection needs no idle lease; every real publication below does.
    const binding = prepareNativeChatMetadataBinding(host, true);
    const defaults = readSettings(host.session().directories).extension_settings?.note ?? {};
    const metadata: NoteMetadata = {
        ...binding.metadata,
        note_prompt: binding.metadata.note_prompt ?? defaults.default ?? '',
        note_depth: binding.metadata.note_depth ?? defaults.defaultDepth ?? 4,
        note_interval: binding.metadata.note_interval ?? defaults.defaultInterval ?? 1,
        note_position: binding.metadata.note_position ?? defaults.defaultPosition ?? 1,
        note_role: binding.metadata.note_role ?? defaults.defaultRole ?? 0,
    };
    if (!value) return currentValue(operation, metadata);

    const next = metadata;
    const text = value;
    switch (operation) {
        case 'text':
            next.note_prompt = text;
            break;
        case 'depth':
        case 'frequency': {
            const number = Number(text);
            if (!Number.isFinite(number)) {
                host.diagnostic('Not a valid number');
                return '';
            }
            next[operation === 'depth' ? 'note_depth' : 'note_interval'] = Math.abs(number);
            break;
        }
        case 'position': {
            const key = text.trim().toLowerCase();
            if (!Object.hasOwn(POSITION_VALUES, key)) {
                host.diagnostic('Not a valid position');
                return '';
            }
            next.note_position = POSITION_VALUES[key];
            break;
        }
        case 'role': {
            const key = text.trim().toLowerCase();
            if (!Object.hasOwn(ROLE_VALUES, key)) {
                host.diagnostic('Not a valid role');
                return '';
            }
            next.note_role = ROLE_VALUES[key];
            break;
        }
    }
    host.assertActive();
    binding.assertCurrent();
    binding.commit(next);
    host.assertActive();
    return currentValue(operation, next);
}
