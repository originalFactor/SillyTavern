import fs from 'node:fs';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';

let source: string | undefined;

/** Fixed source artwork only. Neither account paths nor remote resources are resolved. */
export function modelIconBrowserLibrary(): string {
    if (source !== undefined) return source;
    const directory = path.join(serverDirectory, 'default/content/source-model-icons');
    const icons = Object.fromEntries(fs.readdirSync(directory).filter(name => name.endsWith('.svg')).sort().map(name => [
        name.slice(0, -4), fs.readFileSync(path.join(directory, name), 'utf8'),
    ]));
    source = `Object.defineProperty(window, '__extensionModelIcons', {value:Object.freeze(${JSON.stringify(icons)})});`;
    return source;
}
