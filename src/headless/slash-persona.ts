import { ApiError } from './contract.js';
import { event_types } from './extension-runtime/events.js';
import { deletePersona, findSourcePersona, preparePersonaLock, readPersonaChatLock, readPersonaSourceSnapshot, savePersona, selectSourcePersona } from './persona-management.js';
import { readNativeSlashCharacterImage, slashAvatarNeedsCrop } from './slash-character-avatar.js';
import type { NativeSlashArguments } from './slash-runtime/index.js';
import { personaAvatarRevision, prepareSourcePersonaAvatar } from './tavern-helper-avatars.js';
import { readSourcePersonaLifecycleAvatar } from './source-persona-lifecycle.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { deleteNativeHelperPersona } from './tavern-helper-resource-api.js';

type Snapshot = ReturnType<typeof readPersonaSourceSnapshot>;
type Args = NativeSlashArguments;
const positions = new Map([['inprompt', 0], ['topan', 2], ['bottoman', 3], ['atdepth', 4], ['none', 9]]);
const roles = new Map([['system', 0], ['user', 1], ['assistant', 2]]);

function resolve(host: NativeHelperHost, source: Snapshot, args: Args) {
    if (args.persona !== undefined && typeof args.persona !== 'string') throw Error('Persona requires a name or avatar key.');
    const target = findSourcePersona(source, args.persona ?? '', host.diagnostic);
    if (!target) return;
    const { id, name } = target;
    const descriptors = source.powerUser.persona_descriptions;
    const data = Object.hasOwn(descriptors, id) ? descriptors[id] : {};
    return {
        avatar: id, name, description: data.description ?? '', title: data.title ?? '', position: data.position ?? 0,
        depth: data.depth ?? 2, role: data.role ?? 0, lorebook: data.lorebook ?? '', default: source.powerUser.default_persona === id,
        connections: data.connections ?? [],
    };
}

export async function lockSlashPersona(host: NativeHelperHost, type: unknown, state: boolean | 'toggle' | undefined, active: () => void,
    publish?: (type: 'chat' | 'character' | 'default', apply: () => boolean) => Promise<string>) {
    if (type !== 'chat' && type !== 'character' && type !== 'default') {
        if (!publish) throw Error('Persona lock type must be chat, character or default.');
        host.diagnostic('Unknown Persona lock type.');
        return '';
    }
    const session = host.session();
    const { registration, apply } = preparePersonaLock(session, host.selection(), type, state, active);
    const commit = (write: () => boolean) => publish && state !== undefined ? publish(type, write) : String(write());
    if (!registration) return commit(apply);

    // Never create or overwrite pixels. Re-inspect the same owned image at each publication.
    const { id, name, revision } = registration;
    const imageRevision = () => readSourcePersonaLifecycleAvatar(session, id).revision;
    const avatar = imageRevision();
    const check = () => {
        active();
        if (imageRevision() !== avatar) throw new ApiError(409, 'conflict', 'The selected Persona avatar changed before locking.');
    };
    const save = () => { check(); return registration.save(); };
    if (host.slashPersonaCatalog) await host.slashPersonaCatalog.publish('register', id, revision, save);
    else save();
    try {
        active();
        await host.emit(event_types.PERSONA_CREATED, [{ avatarId: id, name, description: '', title: '' }], undefined, active);
        active();
        return await commit(() => { check(); return apply(); });
    } catch {
        throw new ApiError(409, 'unknown', 'Persona registered, but its creation event or lock could not be confirmed. Inspect Personas and the chat. Do not automatically retry.');
    }
}

export function readSlashPersona(host: NativeHelperHost, args: Args): unknown {
    const persona = resolve(host, readPersonaSourceSnapshot(host.session()), args);
    if (!persona || !args.field) return persona;
    if (typeof args.field !== 'string' || !Object.hasOwn(persona, args.field)) return;
    return persona[args.field as keyof typeof persona];
}

function enumNumber(value: unknown, names: Map<string, number>, allowed: number[]) {
    if (value === undefined) return;
    const number = names.get(String(value).toLowerCase()) ?? Number(value);
    return allowed.includes(number) ? number : undefined;
}

function changes(args: Args) {
    const result: Record<string, string | number> = {};
    for (const key of ['name', 'description', 'title', 'lorebook']) {
        const value = args[key];
        if (value === undefined) continue;
        if (typeof value !== 'string') throw Error(`Persona ${key} requires text.`);
        if (key !== 'name') result[key] = value;
        else if (value.trim()) result.name = value.trim();
    }
    const position = enumNumber(args.descriptionPosition, positions, [0, 1, 2, 3, 4, 9]);
    const role = enumNumber(args.descriptionRole, roles, [0, 1, 2]);
    if (position !== undefined) result.position = position;
    if (role !== undefined) result.role = role;
    if (args.descriptionDepth !== undefined && !Number.isNaN(Number(args.descriptionDepth))) result.depth = Number(args.descriptionDepth);
    return result;
}

export async function saveSlashPersona(host: NativeHelperHost, args: Args, mode: 'create' | 'update' | 'duplicate', select: boolean) {
    await host.flushSettings?.();
    host.assertActive();
    const session = host.session(), source = readPersonaSourceSnapshot(session);
    const original = mode === 'create' ? undefined : resolve(host, source, args);
    if (mode !== 'create' && !original) return '';
    const update = mode === 'update';
    if (update && !Object.hasOwn(source.powerUser.persona_descriptions, original!.avatar)) return '';
    const patch = mode === 'duplicate' ? {} : changes(args);
    const name = String(patch.name ?? original?.name ?? '');
    if (!name) return '';
    if (update && !Object.keys(patch).length && !args.avatar) return original!.avatar;
    const id = update ? original!.avatar : `${Date.now()}-${name.replace(/[^a-zA-Z0-9]/g, '')}.png`;
    const previous = !update || args.avatar ? personaAvatarRevision(session, id) : undefined;
    if (!update && (Object.hasOwn(source.powerUser.personas, id) || Object.hasOwn(source.powerUser.persona_descriptions, id) || previous)) {
        throw new ApiError(409, 'conflict', 'The new Persona avatar key is already in use.');
    }
    const data = {
        description: original?.description ?? '', title: original?.title ?? '', position: original?.position ?? 0,
        depth: original?.depth ?? 2, role: original?.role ?? 0, lorebook: original?.lorebook ?? '', ...patch,
    };
    let image: Buffer | undefined;
    if (mode !== 'duplicate' && args.avatar) {
        if (typeof args.avatar !== 'string') throw Error('Persona avatar requires an image or file name.');
        const avatar = args.avatar.trim();
        const crop = slashAvatarNeedsCrop(session, args.avatarPromptResize);
        if (host.slashPersonaCatalog && (crop || avatar.toLowerCase() === 'prompt')) {
            // Both target snapshots predate user interaction. A cancelled picker
            // drops just the image, never a supplied name or descriptor patch.
            const picked = await host.slashPersonaCatalog.prepareAvatar(avatar, crop, source.revision);
            host.assertActive();
            if (picked !== null) image = await readNativeSlashCharacterImage(host, { avatar: picked, avatarPromptResize: false }, 'persona-' + mode);
            else if (update && !Object.keys(patch).length) return original!.avatar;
        } else image = await readNativeSlashCharacterImage(host, args, 'persona-' + mode);
    }
    host.assertActive();
    if ((!update || image) && personaAvatarRevision(session, id) !== previous) throw new ApiError(409, 'conflict', 'Persona avatar changed before saving.');
    const avatar = mode === 'duplicate' ? original!.avatar : image && new Blob([new Uint8Array(image)]);
    const publish = await prepareSourcePersonaAvatar(session, id, avatar, host.assertActive);
    host.assertActive();
    const save = () => {
        host.assertActive();
        return savePersona(session, id, { ...data, name, expectedRevision: source.revision }, true, publish);
    };
    const revision = host.slashPersonaCatalog ? await host.slashPersonaCatalog.publish(mode, id, source.revision, save) : save().revision;
    const emit = async (event: string, value: unknown) => {
        host.assertActive();
        await host.emit(event, [value], undefined, host.assertActive);
        host.assertActive();
    };
    try {
        if (update) {
            if (patch.name) await emit(event_types.PERSONA_RENAMED, { avatarId: id, oldName: original!.name, newName: name });
            await emit(event_types.PERSONA_UPDATED, id);
        } else {
            await emit(event_types.PERSONA_CREATED, { avatarId: id, name, description: data.description, title: data.title,
                ...(original ? { duplicatedFromAvatarId: original.avatar } : {}) });
            if (select) {
                if (host.slashPersonaCatalog) await host.slashPersonaCatalog.select(id, revision);
                else {
                    await selectSourcePersona(session, host.selection(), id, revision, { assertActive: host.assertActive, emit: host.emit });
                    await emit(event_types.PERSONA_CHANGED, id);
                }
            }
        }
    } catch {
        throw new ApiError(409, 'unknown', 'Persona saved, but selection or event publication could not be confirmed. Inspect Personas and the chat. Do not automatically retry.');
    }
    return id;
}

export async function deleteSlashPersona(host: NativeHelperHost, args: Args, confirm?: (name: string, id: string) => Promise<boolean>) {
    await host.flushSettings?.();
    host.assertActive();
    const session = host.session(), source = readPersonaSourceSnapshot(session);
    const persona = resolve(host, source, args);
    if (!persona) return 'false';
    const { avatar: id, name } = persona;
    const avatar = personaAvatarRevision(session, id);
    if (!avatar) return 'false';
    const { characterId, groupId, chatId } = host.selection();
    const lock = () => (characterId || groupId) && chatId ? readPersonaChatLock(session, characterId, chatId, groupId) : undefined;
    const before = confirm || host.slashPersonaCatalog ? lock() : undefined;
    if (confirm && !await confirm(name, id)) return 'false';
    const verify = () => {
        host.assertActive();
        if (before?.revision !== lock()?.revision || avatar !== personaAvatarRevision(session, id)) throw new ApiError(409, 'conflict', 'Persona avatar or conversation changed during confirmation.');
    };
    if (host.slashPersonaCatalog) {
        const revision = await host.slashPersonaCatalog.publish('delete', id, source.revision, () => {
            verify();
            deletePersona(session, id, source.revision, before && {
                ...(groupId ? { groupId } : { characterId: before.characterId }), chatId: before.chatId, expectedRevision: before.revision,
            }, false, true, true);
        });
        host.assertActive();
        await host.emit(event_types.PERSONA_DELETED, [{ avatarId: id, name }], undefined, host.assertActive);
        host.assertActive();
        if (id === source.selectedId) {
            const successor = source.personas.find(row => row.id !== id && personaAvatarRevision(session, row.id));
            if (successor) await host.slashPersonaCatalog.select(successor.id, revision);
        }
        return 'true';
    }
    if (confirm) verify();
    await deleteNativeHelperPersona(host, id, source.revision, async () => {
        await host.emit(event_types.PERSONA_DELETED, [{ avatarId: id, name }], undefined, host.assertActive);
    });
    return 'true';
}
