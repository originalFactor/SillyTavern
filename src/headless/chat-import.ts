import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { syncDirectory } from './generation-journal.js';
import { ApiError, requireSafeId } from './contract.js';
import { assertChatIdle } from './generation-store.js';
import { readCharacter, resolveChatPath } from './session.js';
import type { HeadlessSession } from './session.js';
import { acquireGenerationOwner } from './generation-owner.js';

const MAX_CHAT_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGES = 10_000;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseTranscript(content: unknown) {
    if (typeof content !== 'string') throw new ApiError(400, 'validation', 'Chat content must be UTF-8 JSONL text.');
    if (Buffer.byteLength(content, 'utf8') > MAX_CHAT_BYTES) throw new ApiError(413, 'validation', 'Chat import exceeds 8 MiB.');
    if (Buffer.from(content, 'utf8').toString('utf8') !== content) throw new ApiError(400, 'validation', 'Chat content is not valid UTF-8 text.');

    const text = content.replace(/\r\n/g, '\n');
    if (text.includes('\r')) throw new ApiError(422, 'validation', 'Chat JSONL contains an invalid line ending.');
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (!lines.length || lines.some(line => !line.trim())) throw new ApiError(422, 'validation', 'Chat JSONL must not contain blank rows.');
    if (lines.length > MAX_MESSAGES + 1) throw new ApiError(413, 'validation', 'Chat import exceeds 10000 messages.');

    let rows: JsonObject[];
    try {
        rows = lines.map(line => {
            const row: unknown = JSON.parse(line);
            if (!isObject(row)) throw new Error('Invalid row');
            return row;
        });
    } catch {
        throw new ApiError(422, 'validation', 'Chat JSONL contains invalid JSON rows.');
    }
    const header = rows[0];
    if (!Object.hasOwn(header, 'chat_metadata') || Object.hasOwn(header, 'mes') || !isObject(header.chat_metadata)) {
        throw new ApiError(422, 'validation', 'Chat JSONL requires one valid metadata header row.');
    }
    for (let index = 1; index < rows.length; index++) {
        if (Object.hasOwn(rows[index], 'chat_metadata')) throw new ApiError(422, 'validation', 'Chat JSONL contains a duplicate metadata header.');
    }
    const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n'), 'utf8');
    if (bytes.length > MAX_CHAT_BYTES) throw new ApiError(413, 'validation', 'Normalized chat import exceeds 8 MiB.');
    return { messageCount: rows.length - 1, bytes };
}

function safeDirectoryChain(directory: string, create: boolean) {
    const absolute = path.resolve(directory);
    const root = path.parse(absolute).root;
    let current = root;
    for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(current);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
                throw new ApiError(422, 'storage', 'Chat storage directory could not be verified.');
            }
            try { fs.mkdirSync(current, { mode: 0o700 }); } catch (mkdirError) {
                if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw new ApiError(422, 'storage', 'Chat storage directory could not be created.');
            }
            try { stat = fs.lstatSync(current); } catch { throw new ApiError(422, 'storage', 'Chat storage directory could not be verified.'); }
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ApiError(422, 'storage', 'Chat storage directory is not a regular directory.');
    }
    return true;
}

function normalizeChatId(value: unknown) {
    if (typeof value !== 'string') throw new ApiError(400, 'validation', 'Chat name must be text.');
    const id = requireSafeId(value.replace(/\.jsonl$/i, ''), 'chatId');
    if (id.trim() !== id || /[. ]$/.test(id) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(id)) {
        throw new ApiError(400, 'validation', 'Chat name is invalid.');
    }
    return id;
}

/** Prepare an opaque create-only import without creating directories or publishing files. */
export async function prepareNativeChatImport(
    session: HeadlessSession,
    characterId: string,
    input: { chatId: string; content: string },
    assertOwner?: () => void,
) {
    const id = requireSafeId(characterId, 'characterId');
    const chatId = normalizeChatId(input?.chatId);
    const { messageCount, bytes } = parseTranscript(input?.content);

    const storage = { root: session.directories.root, chats: session.directories.chats, characters: session.directories.characters };
    const assertStorage = () => {
        if (session.directories.root !== storage.root || session.directories.chats !== storage.chats || session.directories.characters !== storage.characters
            || path.resolve(storage.chats) !== path.resolve(storage.root, 'chats')) {
            throw new ApiError(422, 'storage', 'Chat storage is unavailable.');
        }
        safeDirectoryChain(storage.characters, false);
    };
    assertStorage();
    const character = await readCharacter(session, id);
    assertOwner?.();
    assertStorage();

    const file = resolveChatPath(session, id, chatId);
    const directory = path.dirname(file);
    const chatsRoot = path.resolve(session.directories.chats);
    const relative = path.relative(chatsRoot, directory);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
        throw new ApiError(400, 'validation', 'Chat import path is invalid.');
    }
    safeDirectoryChain(directory, false);

    const assertTargetAbsent = () => {
        try {
            fs.lstatSync(file);
            throw new ApiError(409, 'conflict', 'Chat already exists.');
        } catch (error) {
            if (error instanceof ApiError) throw error;
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApiError(422, 'storage', 'Chat target could not be inspected safely.');
        }
    };
    assertTargetAbsent();

    const assertCharacterCurrent = () => {
        const characterPath = path.join(storage.characters, character.avatar);
        if (!safeDirectoryChain(storage.characters, false)) throw new ApiError(409, 'conflict', 'Character storage changed before chat import.');
        let characterDescriptor: number | undefined;
        try {
            const initial = fs.lstatSync(characterPath, { bigint: true });
            if (initial.isSymbolicLink() || !initial.isFile() || initial.size > BigInt(4 * 1024 * 1024)) throw new Error('Unsafe character snapshot');
            characterDescriptor = fs.openSync(characterPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
            const before = fs.fstatSync(characterDescriptor, { bigint: true });
            if (!before.isFile() || before.size !== initial.size || before.dev !== initial.dev || before.ino !== initial.ino || before.size > BigInt(4 * 1024 * 1024)) throw new Error('Character changed');
            const cardBytes = Buffer.alloc(Number(before.size) + 1);
            let length = 0;
            while (length < cardBytes.length) {
                const count = fs.readSync(characterDescriptor, cardBytes, length, cardBytes.length - length, null);
                if (!count) break;
                length += count;
            }
            const after = fs.fstatSync(characterDescriptor, { bigint: true });
            const current = fs.lstatSync(characterPath, { bigint: true });
            if (current.isSymbolicLink() || length !== Number(before.size) || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs
                || current.dev !== before.dev || current.ino !== before.ino || current.size !== after.size || current.mtimeNs !== after.mtimeNs || current.ctimeNs !== after.ctimeNs
                || crypto.createHash('sha256').update(cardBytes.subarray(0, length)).digest('hex') !== character.revision) throw new Error('Character changed');
        } catch {
            throw new ApiError(409, 'conflict', 'Character changed before chat import.');
        } finally {
            if (characterDescriptor !== undefined) fs.closeSync(characterDescriptor);
        }
    };
    const assertCurrent = () => {
        assertOwner?.();
        assertStorage();
        safeDirectoryChain(directory, false);
        assertTargetAbsent();
        assertCharacterCurrent();
        assertChatIdle(session.handle, id, chatId, session.directories);
    };
    let consumed = false;
    return {
        assertCurrent,
        publish() {
            if (consumed) throw new ApiError(409, 'conflict', 'This chat import has already been published or attempted.');
            assertCurrent();
            if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
            assertChatIdle(session.handle, id, chatId, session.directories);
            assertOwner?.();
            assertStorage();
            consumed = true;
            if (!safeDirectoryChain(directory, true) || !safeDirectoryChain(storage.characters, false)) throw new ApiError(409, 'conflict', 'Chat storage changed before publication.');
            let descriptor: number | undefined;
            let created = false;
            try {
                descriptor = fs.openSync(file, 'wx', 0o600);
                created = true;
                fs.writeFileSync(descriptor, bytes);
                fs.fsyncSync(descriptor);
                fs.closeSync(descriptor);
                descriptor = undefined;
                syncDirectory(directory);
            } catch (error) {
                if (descriptor !== undefined) fs.closeSync(descriptor);
                if (created) { try { fs.unlinkSync(file); } catch { /* An incomplete import remains for explicit inspection. */ } }
                if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'conflict', 'Chat already exists.');
                throw new ApiError(422, 'storage', 'Chat import could not be committed safely.');
            }

            const revision = crypto.createHash('sha256').update(bytes).digest('hex');
            return { characterId: id, chatId, fileName: path.basename(file), revision, messageCount };
        },
    };
}

/** Create-only import of an opaque, validated JSONL transcript for an existing character. */
export async function importNativeChat(
    session: HeadlessSession,
    characterId: string,
    input: { chatId: string; content: string },
    assertOwner?: () => void,
) {
    return (await prepareNativeChatImport(session, characterId, input, assertOwner)).publish();
}
