import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ApiError } from './contract.js';
import { editableSettings } from './macro-management.js';
import { writeSettings } from './session.js';
import { backgroundCatalog, choiceUrl } from './slash-background.js';
import { backgroundPixels, readBackgroundImage } from './source-image.js';
import { prepareNativeChatMetadataBinding } from './tavern-helper-chat-api.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { deriveBackgroundName, generateThemePalette } from './theme-palette.js';
import { themePatch } from './ui-theme.js';
import { inspectThemeTarget, saveGeneratedTheme } from './slash-ui-presets.js';

/** Match an exact catalog entry or its source CSS spelling. Never fetch or parse arbitrary CSS. */
export async function generateBackgroundTheme(host: NativeHelperHost, query: string, name: string, force: boolean,
    reviewed?: (publish: () => void) => Promise<void>): Promise<string> {
    host.assertActive();
    const session = host.session(), temporary = host.temporaryChat?.();
    const { directories } = session;
    if (query.length > 2048) throw new ApiError(413, 'validation', 'Background query exceeds 2048 characters.');
    const binding = host.selection().chatId || temporary ? prepareNativeChatMetadataBinding(host, true) : undefined;
    const metadata = binding?.metadata;
    const settings = editableSettings(session);
    const url = metadata?.custom_background || settings.background?.url;
    if (!query && (!url || url === 'none')) {
        host.diagnostic('No background image set.');
        return '';
    }
    const choose = () => {
        const catalog = backgroundCatalog(session, 'az', metadata?.chat_backgrounds);
        return catalog.find(item => query ? item.bgfile === query || (item.custom && choiceUrl(item) === query) : choiceUrl(item) === url);
    };
    const choice = choose();
    if (!choice) throw new ApiError(400, 'validation', 'Background must identify a local account or chat background.');
    const source = choice.custom ? choice.bgfile : encodeURIComponent(choice.bgfile);
    const themeName = name || 'bgcol - ' + deriveBackgroundName(source);
    const directory = directories.themes;
    if (path.resolve(directory) !== path.resolve(directories.root, 'themes')) throw new ApiError(422, 'storage', 'Invalid theme directory.');
    const target = inspectThemeTarget(directory, themeName);
    if (target.exists && !force) {
        host.diagnostic('A theme with this name already exists. Pass force=true to overwrite.');
        return '';
    }
    const bytes = readBackgroundImage(session, choice);
    const pixels = await backgroundPixels(bytes);
    host.assertActive();
    const palette = generateThemePalette(pixels);
    const prior = settings.power_user;
    // Preserve only the source theme fields. Existing CSS and unrelated settings stay in settings.json.
    const patch = themePatch({ ...prior, ...palette, custom_css: undefined, name: themeName });
    const { theme, ...preferences } = patch;
    if (host.flushSettings) { await host.flushSettings(); host.assertActive(); }
    const publish = () => {
        host.assertActive();
        binding?.assertCurrent();
        const latest = editableSettings(session);
        if (temporary !== host.temporaryChat?.() || (!query && !metadata?.custom_background && !isDeepStrictEqual(latest.background, settings.background))
            || Object.keys(patch).some(key => !isDeepStrictEqual(prior[key], latest.power_user[key]))
            || !isDeepStrictEqual(choice, choose()) || !bytes.equals(readBackgroundImage(session, choice))) {
            throw new ApiError(409, 'conflict', 'Background or theme preferences changed during generation.');
        }
        const stored = editableSettings(session, false);
        Object.assign(stored.power_user ??= {}, patch);
        host.assertActive();
        saveGeneratedTheme(directory, { name: String(theme), ...preferences }, target);
        try {
            writeSettings(directories, stored);
        } catch {
            throw new ApiError(500, 'storage', 'Theme saved but application could not be confirmed. Inspect settings before retrying.');
        }
    };
    if (reviewed) await reviewed(publish);
    else publish();
    return '';
}
