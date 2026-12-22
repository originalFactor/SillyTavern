import fs from 'node:fs';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';

let source: string | undefined;

/** Embed only the four packaged upstream stock avatars; never resolve user paths. */
export function stockAvatarBrowserLibrary(): string {
    if (source !== undefined) return source;
    const avatars = Object.fromEntries(['ai4.png', 'five.png', 'quill.png', 'user-default.png'].map(name => [
        `img/${name}`,
        `data:image/png;base64,${fs.readFileSync(path.join(serverDirectory, 'default/content/source-avatars', name)).toString('base64')}`,
    ]));
    source = `Object.defineProperty(window, '__extensionStockAvatars', {value:Object.freeze(${JSON.stringify(avatars)})});`;
    return source;
}
