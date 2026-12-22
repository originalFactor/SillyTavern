import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Fuse from 'fuse.js';
import mime from 'mime-types';
import { ApiError } from './contract.js';
import { editableSettings } from './macro-management.js';
import { writeSettings, type HeadlessSession } from './session.js';
import { prepareNativeChatMetadataBinding } from './tavern-helper-chat-api.js';
import { resolveSourceDisplayMediaPath } from './tavern-helper-display-media.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

const defaultName = '__transparent.png';
const backgroundUrl = (name: string) => `url("backgrounds/${encodeURIComponent(name)}")`;
const image = (name: string) => (mime.lookup(name) || '').startsWith('image/');

type Choice = { bgfile: string; custom: boolean; added: number };

export const choiceUrl = (item: Choice) => item.custom ? `url("${encodeURI(item.bgfile)}")` : backgroundUrl(item.bgfile);

/** Only catalogued local names can become CSS URLs. Never interpret the query as a path. */
export function backgroundCatalog(session: HeadlessSession, order: string, custom?: unknown) {
    const { root, backgrounds } = session.directories;
    if (path.resolve(backgrounds) !== path.resolve(root, 'backgrounds') || !fs.lstatSync(backgrounds).isDirectory()) {
        throw new ApiError(422, 'storage', 'Background directory is unavailable.');
    }
    const files = fs.readdirSync(backgrounds, { withFileTypes: true });
    const local: Choice[] = [], chat: Choice[] = [];
    const byDate = order === 'newest' || order === 'oldest';
    if (files.length + (Array.isArray(custom) ? custom.length : 0) > 10000) throw new ApiError(413, 'storage', 'Background catalog exceeds 10000 entries.');
    for (const file of files) {
        if (!file.isFile() || !image(file.name) || /[\\\x00-\x1f]/.test(file.name)) continue;
        const stat = byDate ? fs.lstatSync(path.join(backgrounds, file.name)) : undefined;
        local.push({ bgfile: file.name, custom: false, added: stat?.birthtimeMs || stat?.mtimeMs || 0 });
    }
    if (Array.isArray(custom)) for (const name of custom) {
        if (typeof name !== 'string' || !image(name)) continue;
        try { resolveSourceDisplayMediaPath(session, name, true); }
        catch (error) {
            if (error instanceof ApiError && error.status === 400) continue;
            throw error;
        }
        chat.push({ bgfile: name, custom: true, added: 0 });
    }
    const direction = order === 'za' || order === 'newest' ? -1 : 1;
    const compare = new Intl.Collator(undefined, { sensitivity: 'base' }).compare;
    const sort = (a: Choice, b: Choice) => direction * (byDate ? a.added - b.added : compare(a.bgfile, b.bgfile));
    local.sort(sort);
    chat.sort(sort);
    return chat.length ? local.concat(chat) : local;
}

async function chooseBackground(catalog: Choice[], generate: (prompt: string) => Promise<string>) {
    const options = catalog.map(item => ({ choice: item, text: item.bgfile.slice(0, item.bgfile.lastIndexOf('.')).trim() })).filter(option => option.text);
    if (!options.length) return;
    const list = options.map(option => `- ${option.text}`).join('\n');
    const reply = await generate(`Ignore previous instructions and choose a location ONLY from the provided list that is the most suitable for the current scene. Do not output any other text:\n${list}`);
    if (!reply) return;
    if (reply.length > 2048) throw new ApiError(413, 'validation', 'Background reply exceeds 2048 characters.');
    const match = new Fuse(options, { keys: ['text'] }).search(reply, { limit: 1 })[0];
    if (match) return match.item.choice;
    const lower = reply.toLowerCase();
    return options.find(option => lower.includes(option.text.toLowerCase()))?.choice;
}

type Action = 'select' | 'lock' | 'unlock' | ((prompt: string) => Promise<string>);

export async function executeNativeBackground(host: NativeHelperHost, action: Action, query = '', publishReviewed?: (publish: () => void) => Promise<void>): Promise<string> {
    host.assertActive();
    const session = host.session(), selection = host.selection(), temporary = host.temporaryChat?.();
    if (action === 'lock' && !selection.chatId) {
        host.diagnostic('Select a chat to lock the background for it');
        return '';
    }
    const assertTarget = () => {
        host.assertActive();
        const current = host.selection();
        if (temporary !== host.temporaryChat?.() || selection.chatId !== current.chatId || selection.characterId !== current.characterId || selection.groupId !== current.groupId) {
            throw new ApiError(409, 'conflict', 'Background target changed while the command was pending.');
        }
    };
    if (query.length > 2048) throw new ApiError(413, 'validation', 'Background query exceeds 2048 characters.');
    if ((typeof action === 'function' || query) && host.flushSettings) {
        await host.flushSettings();
        assertTarget();
    }
    const read = () => {
        const settings = editableSettings(session, false);
        const background = settings.background;
        if (background != null && (typeof background !== 'object' || Array.isArray(background))) throw new ApiError(422, 'storage', 'Background settings are malformed.');
        return settings;
    };
    let settings = read();
    const background = settings.background;
    const name = typeof background?.name === 'string' && background.name && background.url ? background.name : defaultName;
    if (action === 'select' && !query) return name;
    const bind = () => selection.chatId || temporary ? prepareNativeChatMetadataBinding(host, true) : undefined;
    let binding = bind();
    const metadata = binding?.metadata;
    // Browser approval can change while waiting for the publication lock. Re-read
    // unrelated settings instead of replacing them with the pre-review snapshot.
    const publish = (commit: (latest: typeof settings) => void) => {
        if (!publishReviewed) return commit(settings);
        return publishReviewed(() => {
            assertTarget();
            binding?.assertCurrent();
            const latest = read();
            if (!isDeepStrictEqual(latest.background, background)) throw new ApiError(409, 'conflict', 'Background settings changed before publication.');
            commit(latest);
        });
    };
    if (action === 'unlock') {
        const chat = binding;
        if (chat && metadata && Object.hasOwn(metadata, 'custom_background')) {
            delete metadata.custom_background;
            await publish(() => chat.commit(metadata));
        }
        return '';
    }
    if (action === 'lock' && binding) {
        const chat = binding, url = backgroundUrl(name);
        if (metadata?.custom_background !== url) await publish(() => chat.commit({ ...metadata, custom_background: url }));
        return '';
    }
    const matchQuery = () => {
        const catalog = backgroundCatalog(session, background?.sortOrder, metadata?.chat_backgrounds);
        return new Fuse(catalog, { keys: ['bgfile'] }).search(query, { limit: 1 })[0]?.item;
    };
    let target: Choice | undefined;
    let assertCatalog: (() => void) | undefined;
    if (typeof action === 'function') {
        const catalog = backgroundCatalog(session, background?.sortOrder);
        target = await chooseBackground(catalog, action);
        assertTarget();
        if (target) {
            // Quiet generation may itself save macros. Keep those writes, but never retarget a late reply.
            settings = read();
            binding = bind();
            assertCatalog = () => {
                const current = backgroundCatalog(session, settings.background?.sortOrder);
                if (current.length !== catalog.length || current.some((item, i) => item.bgfile !== catalog[i].bgfile)) {
                    throw new ApiError(409, 'conflict', 'Background catalog changed during generation. No background was applied.');
                }
            };
            assertCatalog();
            if (background?.name !== settings.background?.name || background?.url !== settings.background?.url
                || metadata?.custom_background !== binding?.metadata.custom_background) {
                throw new ApiError(409, 'conflict', 'Background choices or lock changed during generation. No background was applied.');
            }
        }
    } else {
        target = matchQuery();
    }
    if (!target) {
        host.diagnostic('No matching local background found.');
        return '';
    }
    const url = choiceUrl(target);
    host.assertActive();
    const locked = target.custom || metadata?.custom_background ? binding : undefined;
    if (locked ? locked.metadata.custom_background === url : settings.background?.name === target.bgfile && settings.background.url === url) return '';
    await publish(latest => {
        if (publishReviewed && assertCatalog) assertCatalog();
        else if (publishReviewed) {
            const current = matchQuery();
            if (current?.bgfile !== target.bgfile || current.custom !== target.custom) throw new ApiError(409, 'conflict', 'Background selection changed before publication.');
        }
        if (locked) locked.commit({ ...locked.metadata, custom_background: url });
        else {
            latest.background = { ...(latest.background ?? { fitting: 'classic', animation: false, sortOrder: 'az' }), name: target.bgfile, url };
            writeSettings(session.directories, latest);
        }
    });
    return '';
}
