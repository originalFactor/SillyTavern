import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { readSettings } from './session.js';
import { decodeAvatarBase64, readCharacterAvatar, readPersonaAvatar } from './tavern-helper-avatars.js';
import { ApiError } from './contract.js';
import { sourceAvatarMime } from './source-persona-lifecycle.js';
import { SourceImageJimp } from './source-image-codecs.js';
import { stripCardMetadata } from './charx.js';

async function inlineAvatar(value: string): Promise<Buffer> {
    const prefix = /^data:(image\/(?:png|apng|jpeg|webp));base64,/.exec(value);
    if (!prefix) throw new ApiError(422, 'validation', 'Avatar requires base64 PNG, APNG, JPEG or WebP.');
    const bytes = decodeAvatarBase64(value.slice(prefix[0].length));
    const mime = sourceAvatarMime(bytes);
    if (!mime || mime !== (prefix[1] === 'image/apng' ? 'image/png' : prefix[1])) throw new ApiError(422, 'validation', 'Avatar format or dimensions are invalid.');
    try {
        if (mime === 'image/png') return stripCardMetadata(bytes);
        const png = await (await SourceImageJimp.read(bytes)).getBuffer('image/png');
        if (png.length > 4 * 1024 * 1024) throw new ApiError(413, 'validation', 'Converted avatar exceeds 4 MiB.');
        return png;
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'validation', 'Could not convert avatar pixels.');
    }
}

export function slashAvatarNeedsCrop(session: ReturnType<NativeHelperHost['session']>, resize: unknown) {
    return !['off', 'false', '0'].includes(String(resize).trim().toLowerCase()) && !readSettings(session.directories).power_user?.never_resize_avatars;
}

/** Resolve owned or inline pixels without implicitly authorizing a picker, crop dialog or external fetch. */
export async function readNativeSlashCharacterImage(host: Pick<NativeHelperHost, 'session' | 'assertActive'>, args: Record<string, unknown>, command: string): Promise<Buffer | undefined> {
    if (!args.avatar) return undefined;
    const input = String(args.avatar).trim();
    if (input.toLowerCase() === 'prompt') throw Error(`/${command} avatar=prompt requires an approved browser file picker.`);
    const session = host.session();
    if (slashAvatarNeedsCrop(session, args.avatarPromptResize)) {
        throw Error(`/${command} avatar requires an approved browser crop dialog, avatarPromptResize=false, or the Never resize avatars setting.`);
    }
    const avatar = input.startsWith('/') ? input.slice(1) : !input.includes('/') && input.endsWith('.png') ? 'characters/' + input : input;
    let image: Buffer;
    if (input.startsWith('data:image/')) {
        image = await inlineAvatar(input);
    } else if (avatar.startsWith('characters/') && avatar.endsWith('.png')) {
        image = (await readCharacterAvatar(session, avatar.slice('characters/'.length, -4))).bytes;
    } else if (avatar.startsWith('User Avatars/')) {
        image = (await readPersonaAvatar(session, avatar.slice('User Avatars/'.length))).bytes;
    } else {
        throw Error(`/${command} avatar accepts owned character or registered Persona PNG paths or inline images, not external URLs or arbitrary asset paths.`);
    }
    host.assertActive();
    return image;
}
