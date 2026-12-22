import fs from 'node:fs';
import path from 'node:path';
import Fuse from 'fuse.js';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { isDeepStrictEqual } from 'node:util';
import { acquireGenerationOwner } from './generation-owner.js';
import { serverDirectory } from '../server-directory.js';
import { themePatch } from './ui-theme.js';
import { readBoundedFile } from './bounded-file.js';
import { ApiError, requirePresetName } from './contract.js';
import { validateMovingUiState } from './tavern-helper-browser-avatar-ui.js';

const MAX_FILE = 256 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
type Preset = { name: string } & Record<string, unknown>;
function invalid(): never {
    throw new ApiError(422, 'storage', 'UI presets are unreadable or exceed the safe storage limits.');
}

/** Use the account directory's sorted JSON files, never a path derived from the requested name. */
function catalog(directory: string, visit?: (file: string, bytes: Buffer, value?: Preset) => void): Preset[] {
    const presets: Preset[] = [];
    try {
        if (!fs.existsSync(directory)) return presets;
        const root = fs.lstatSync(directory);
        if (!root.isDirectory() || root.isSymbolicLink()) invalid();
        const files = fs.readdirSync(directory).filter(file => path.extname(file) === '.json');
        if (files.length > 512) invalid();
        let remaining = MAX_TOTAL;
        const decoder = new TextDecoder('utf-8', { fatal: true });
        for (const file of files.sort()) {
            const bytes = readBoundedFile(path.join(directory, file), Math.min(remaining, MAX_FILE), invalid)!;
            remaining -= bytes.length;
            let value: Preset;
            try { value = JSON.parse(decoder.decode(bytes)); }
            catch { visit?.(file, bytes); continue; } // Source skips malformed JSON in the settings catalog.
            visit?.(file, bytes, value);
            if (typeof value?.name !== 'string' || !value.name.trim()) continue;
            if (value.name.length > 1024 || /[\u0000-\u001f\u007f-\u009f]/u.test(value.name)) invalid();
            presets.push(value);
        }
    } catch (error) {
        if (error instanceof ApiError) throw error;
        invalid();
    }
    return presets;
}

export function movingUiNames(directory: string): string[] {
    return catalog(directory).map(item => item.name);
}

function find(presets: Preset[], query: string) {
    if (query.length > 1024) throw new ApiError(400, 'validation', 'UI preset names cannot exceed 1024 characters.');
    return new Fuse(presets, { keys: [{ name: 'name', weight: 1 }] }).search(query, { limit: 1 })[0]?.item;
}

export function selectMovingUiPreset(directory: string, query: string) {
    const preset = find(catalog(directory), query);
    if (!preset) return undefined;
    validateMovingUiState(preset.movingUIState);
    return { name: preset.name, state: preset.movingUIState };
}

function themes(directory: string) {
    const available = catalog(directory);
    const names = new Set(available.map(item => item.name));
    for (const theme of catalog(path.join(serverDirectory, 'default/content/themes'))) {
        if (!names.has(theme.name)) available.push(theme);
    }
    return available;
}

export function themeNames(directory: string) {
    return themes(directory).map(item => item.name);
}

export function selectTheme(directory: string, query: string) {
    const theme = find(themes(directory), query);
    return theme && themePatch(theme);
}

/** Bind force to the same named file only. Malformed files still count against storage limits. */
export function inspectThemeTarget(directory: string, name: string) {
    const file = requirePresetName(name) + '.json';
    if (sanitize(file) !== file || Buffer.from(name).toString() !== name || /^(?:CONIN\$|CONOUT\$|COM[¹²³]|LPT[¹²³])(?:\.|$)/iu.test(name)) {
        throw new ApiError(400, 'validation', 'Invalid theme filename.');
    }
    let count = 0, total = 0, previous: Buffer | undefined;
    const collision = () => { throw new ApiError(409, 'conflict', 'Theme name conflicts with another file.'); };
    catalog(directory, (entry, bytes, value) => {
        if (entry === file && value?.name === name) previous = bytes;
        else {
            if (entry.toLowerCase() === file.toLowerCase() || value?.name === name) collision();
            count++;
            total += bytes.length;
        }
    });
    if (!previous && fs.existsSync(path.join(directory, file))) collision();
    const exists = Boolean(previous) || catalog(path.join(serverDirectory, 'default/content/themes')).some(item => item.name === name);
    return { file, previous, exists, count, total };
}

export function saveGeneratedTheme(directory: string, theme: Preset, target: ReturnType<typeof inspectThemeTarget>) {
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    const current = inspectThemeTarget(directory, theme.name);
    if (current.file !== target.file || current.exists !== target.exists || !isDeepStrictEqual(current.previous, target.previous)) {
        throw new ApiError(409, 'conflict', 'Theme changed before publication.');
    }
    const content = JSON.stringify(theme, null, 4);
    const size = Buffer.byteLength(content);
    if (current.count >= 512 || size > MAX_FILE || current.total + size > MAX_TOTAL) invalid();
    try {
        if (!fs.existsSync(directory)) fs.mkdirSync(directory);
        writeFileAtomicSync(path.join(directory, current.file), content, { encoding: 'utf8', mode: 0o600, fsync: true });
    } catch {
        throw new ApiError(500, 'storage', 'Could not confirm the theme save. Inspect themes before retrying.');
    }
}
