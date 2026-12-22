import fs from 'node:fs';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';

let source: string | undefined;
const directory = path.join(serverDirectory, 'default/content/source-fontawesome');
let catalog: readonly (readonly string[])[] | undefined;

/** The packaged stylesheet has flat rules. Keep selector order: only the first alias is a result. */
export function nativeIconCatalog(): readonly (readonly string[])[] {
    if (catalog) return catalog;
    const css = fs.readFileSync(path.join(directory, 'fontawesome.min.css'), 'utf8');
    const groups: (readonly string[])[] = [];
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/(?:^|;)\s*content\s*:/.test(body)) continue;
        const aliases = selectors.trim().split(/,\s*/).map(selector => selector.split(/::?before/)[0].slice(1));
        if (aliases.length > 32 || aliases.some(name => name.length > 128 || !/^fa-[a-z0-9-]+$/.test(name))) throw new Error('Invalid packaged icon rule.');
        groups.push(Object.freeze(aliases));
    }
    if (!groups.length || groups.length > 4096) throw new Error('Invalid packaged icon catalog.');
    return catalog = Object.freeze(groups);
}

/** Source dependency data only: no upstream routes or externally loaded fonts. */
export function fontAwesomeBrowserLibrary(): string {
    if (source !== undefined) return source;
    const font = fs.readFileSync(path.join(directory, 'fa-solid-900.woff2')).toString('base64');
    const files = {
        'fontawesome.min.css': fs.readFileSync(path.join(directory, 'fontawesome.min.css'), 'utf8'),
        'solid.min.css': fs.readFileSync(path.join(directory, 'solid.min.css'), 'utf8')
            .replace(/src:[^}]+/, `src:url(data:font/woff2;base64,${font}) format("woff2")`),
    };
    source = `Object.defineProperty(window, '__extensionFontAwesome', {value:Object.freeze(${JSON.stringify(files)})});`;
    return source;
}
