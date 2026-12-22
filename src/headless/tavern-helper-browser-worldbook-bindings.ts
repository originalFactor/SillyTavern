import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ApiError } from './contract.js';
import { readCharacter, readCharacterSync, type HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { prepareCharacterSave } from './character-management.js';
import { prepareNativeChatWorldbookBinding, type PreparedNativeChatWorldbookBinding } from './tavern-helper-chat-api.js';
import { getWorldBook, getWorldSettings, listWorldBooks, preflightWorldBookSave, saveWorldBook, preflightTavernHelperWorldSettings, saveTavernHelperWorldSettings, readTavernHelperWorldSettingsRevision } from './world-info-management.js';

type Data = Record<string, any>;
type Host = { session: HeadlessSession; selection: HelperSelection; assertActive(): void; beforeCommit(): Promise<void> };
const name = z.string().min(1).max(512);
const names = z.array(name).max(512).refine(value => new Set(value).size === value.length);
const scope = z.enum(['global', 'character', 'chat']);
const expectedRevision = z.string().min(1).max(512);
export const bindingInspectArgs = z.object({ scope }).strict();
export const bindingMutateArgs = z.union([
    z.object({ scope: z.literal('global'), method: z.literal('bind'), expectedRevision, value: names }).strict(),
    z.object({ scope: z.literal('character'), method: z.literal('bind'), expectedRevision, value: z.object({ primary: name.nullable().optional(), additional: names.optional() }).strict() }).strict(),
    z.object({ scope: z.literal('chat'), method: z.literal('bind'), expectedRevision, value: name.nullable() }).strict(),
    z.object({ scope: z.literal('chat'), method: z.literal('getOrCreate'), expectedRevision, name: name.optional() }).strict(),
]);
type Scope = z.infer<typeof scope>;
type Mutation = z.infer<typeof bindingMutateArgs>;
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = () => new ApiError(409, 'conflict', 'Worldbook bindings or their documents changed after inspection. Inspect again before saving.');

/** A binding revision fences complete documents and every admitted book, not just displayed names. */
export async function inspectBrowserWorldbookBindings(host: Host, scope: Scope) {
    host.assertActive();
    let settingsRevision = readTavernHelperWorldSettingsRevision(host.session);
    const doc = getWorldSettings(host.session);
    const wi: Data = doc.settings.world_info ?? {};
    const stored = z.object({ globalSelect: names.optional(), charLore: z.array(z.object({ name, extraBooks: names }).passthrough()).max(512).optional() }).passthrough().safeParse(wi);
    if (!stored.success) throw new ApiError(422, 'storage', 'Stored Worldbook bindings are invalid.');
    const settings = structuredClone(doc.settings), books = new Map<string, string | null>();
    let character: { id: string; avatar: string; data: Data; raw: Data; revision: string } | undefined;
    let chat: PreparedNativeChatWorldbookBinding | undefined;
    let value: string[] | { primary: string | null; additional: string[] } | string | null;
    if (scope === 'global') value = [...(stored.data.globalSelect ?? [])];
    else if (scope === 'character') {
        if (!host.selection.characterId || host.selection.groupId) throw new ApiError(409, 'conflict', 'No explicit current character is selected.');
        character = await readCharacter(host.session, host.selection.characterId);
        host.assertActive();
        if (character.data.extensions !== undefined && !z.object({ world: z.string().nullable().optional() }).passthrough().safeParse(character.data.extensions).success) throw new ApiError(422, 'storage', 'Stored character Worldbook extensions are invalid.');
        const primary = character.data.extensions?.world ?? null;
        value = { primary: primary || null, additional: [...(stored.data.charLore?.find(row => row.name === character!.avatar.replace(/\.[^/.]+$/, ''))?.extraBooks ?? [])] };
    } else {
        chat = prepareNativeChatWorldbookBinding({ session: () => host.session, selection: () => host.selection, assertActive: host.assertActive }, true);
        value = chat.name || null;
    }
    listWorldBooks(host.session);
    const admitBook = (name: string, allowMissing = false) => {
        if (books.has(name)) return;
        try { books.set(name, getWorldBook(host.session, name).revision); }
        catch (error) {
            if (!allowMissing || !(error instanceof ApiError) || error.status !== 404) throw error;
            books.set(name, null);
        }
    };
    // Settings publication validates all saved selections, including duplicate character rows.
    if (scope !== 'chat') {
        for (const name of stored.data.globalSelect ?? []) admitBook(name);
        for (const row of stored.data.charLore ?? []) for (const name of row.extraBooks) admitBook(name);
        if (character?.data.extensions?.world) admitBook(character.data.extensions.world);
    } else if (chat!.name) admitBook(chat!.name, true);
    const assertCurrent = () => {
        host.assertActive();
        if (readTavernHelperWorldSettingsRevision(host.session) !== settingsRevision) throw conflict();
        if (character && readCharacterSync(host.session, character.id).revision !== character.revision) throw conflict();
        chat?.assertCurrent();
        for (const [name, revision] of books) {
            let current: string | null;
            try { current = getWorldBook(host.session, name).revision; }
            catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; current = null; }
            if (current !== revision) throw conflict();
        }
    };
    assertCurrent();
    const revision = hash([scope, host.selection, settingsRevision, character?.revision ?? null, chat?.revision ?? null, [...books]]);
    return { wire: { scope, revision, value }, settings, settingsDocRevision: doc.revision, character, chat, books, assertCurrent, admitBook,
        assertWritable() { assertCurrent(); chat?.assertWritable(); },
        settingsPublished() { settingsRevision = readTavernHelperWorldSettingsRevision(host.session); },
        bookPublished(name: string) { books.set(name, getWorldBook(host.session, name).revision); },
    };
}

export async function prepareBrowserWorldbookBindingMutation(host: Host, args: Mutation) {
    const snapshot = await inspectBrowserWorldbookBindings(host, args.scope);
    if (snapshot.wire.revision !== args.expectedRevision) throw conflict();
    const steps: Array<() => void> = [];
    let value: string | undefined;
    if (args.scope === 'chat') {
        const binding = snapshot.chat!;
        if (args.method === 'getOrCreate' && binding.name && snapshot.books.get(binding.name) !== null) value = binding.name;
        else {
            const creating = args.method === 'getOrCreate';
            const name = creating ? args.name ?? `Chat Book ${host.selection.chatId}`.replace(/[^a-z0-9]/gi, '_').replace(/_{2,}/g, '_').slice(0, 64) : args.value;
            if (creating || name !== (binding.name || null)) {
                if (creating) {
                    value = name!;
                    const body = { expectedRevision: null, book: { entries: {} } };
                    preflightWorldBookSave(host.session, name!, body);
                    snapshot.admitBook(name!, true);
                    const publication = binding.prepare(name!, name!);
                    steps.push(() => { saveWorldBook(host.session, name!, body, snapshot.assertWritable); snapshot.bookPublished(name!); });
                    steps.push(() => { publication.publish(); });
                } else {
                    if (name !== null) snapshot.admitBook(name);
                    const publication = binding.prepare(name);
                    steps.push(() => { publication.publish(); });
                }
            }
        }
    } else {
        const settings = snapshot.settings, wi: Data = settings.world_info ?? {};
        let settingsChanged = false;
        let cardPublication: (() => unknown) | undefined;
        if (args.scope === 'global') {
            for (const name of args.value) snapshot.admitBook(name);
            settingsChanged = !isDeepStrictEqual(snapshot.wire.value, args.value);
            if (settingsChanged) wi.globalSelect = args.value;
        } else {
            const character = snapshot.character!, old = snapshot.wire.value as { primary: string | null; additional: string[] };
            if (args.value.primary !== undefined && args.value.primary !== old.primary) {
                if (args.value.primary !== null) snapshot.admitBook(args.value.primary);
                const card = structuredClone(character.raw), data = card.data ?? card;
                const extensions = data.extensions ??= {};
                if (args.value.primary === null) {
                    delete extensions.world;
                    if (old.primary) delete data.character_book;
                } else extensions.world = args.value.primary;
                cardPublication = prepareCharacterSave(host.session, { characterId: character.id, card, expectedRevision: character.revision, create: false, assertActive: snapshot.assertCurrent });
            }
            if (args.value.additional !== undefined) {
                for (const name of args.value.additional) snapshot.admitBook(name);
                const rows: Data[] = wi.charLore ?? [], key = character.avatar.replace(/\.[^/.]+$/, ''), index = rows.findIndex(row => row.name === key);
                if (!args.value.additional.length && index >= 0) {
                    rows.splice(index, 1);
                    settingsChanged = true;
                } else if (!isDeepStrictEqual(args.value.additional, old.additional)) {
                    if (index < 0) rows.push({ name: key, extraBooks: args.value.additional });
                    else rows[index].extraBooks = args.value.additional;
                    settingsChanged = true;
                }
                if (settingsChanged) wi.charLore = rows;
            }
        }
        if (settingsChanged) {
            settings.world_info = wi;
            const body = { expectedRevision: snapshot.settingsDocRevision, settings };
            preflightTavernHelperWorldSettings(host.session, body);
            steps.push(() => { saveTavernHelperWorldSettings(host.session, body); snapshot.settingsPublished(); });
        }
        // The card is last: changing its source-scope revision retires the reviewed realm.
        if (cardPublication) steps.push(() => { cardPublication!(); });
    }
    const assertCurrent = steps.length ? snapshot.assertWritable : snapshot.assertCurrent;
    assertCurrent();
    return { changed: steps.length > 0, value, assertCurrent, async publish() {
        let publicationAttempted = false;
        try {
            for (const step of steps) {
                await host.beforeCommit();
                assertCurrent();
                publicationAttempted = true;
                step();
            }
        } catch (error) {
            if (publicationAttempted) throw new ApiError(503, 'unknown', 'Native Worldbook binding publication could not be confirmed. Inspect saved state, including any newly created book; do not replay.');
            throw error;
        }
    } };
}
