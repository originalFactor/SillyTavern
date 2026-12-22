import fs from 'node:fs';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';

let sound: string | undefined;

/** Fixed upstream message sound, not a guest-controlled media or authenticated URL. */
export function packagedMessageSound(): string {
    if (sound !== undefined) return sound;
    const bytes = fs.readFileSync(path.join(serverDirectory, 'default/content/source-sounds/message.mp3'));
    const encoded = `data:audio/mpeg;base64,${bytes.toString('base64')}`;
    if (!bytes.length || encoded.length > 16_384) throw Error('The packaged message sound is missing or exceeds its transport limit.');
    sound = encoded;
    return sound;
}
