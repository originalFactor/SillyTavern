import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './contract.js';
import { createChat, readSettings, resolveChatPath, writeChat, writeSettings } from './session.js';
import { assertChatIdle } from './generation-store.js';
import { parseExampleIntoIndividual } from './macro-runtime/compat/instruct.js';
import { evaluateNativeMacros, inMacroFrame, upstreamMacroScript } from './macro-runtime/index.js';
import { defaultReasoningSettings } from './prompt-runtime/compat/reasoning-defaults.js';
import { providerModel } from './provider-connections.js';
import { textProviderModel } from './provider-text-settings.js';
import type { WorldInfoMacroChanges } from './world-info-runtime/loaded-callback.js';

const clone = (value: any) => JSON.parse(JSON.stringify(value ?? {}));
const digest = (value: any) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function variableMap(value: any, frame: any) {
    if (value == null) value = {};
    if (typeof value !== 'object' || Array.isArray(value)) throw new ApiError(422, 'validation', 'Macro variables must be a JSON object.');
    const target = Object.assign(Object.create(null), clone(value));
    const sizeOf = (key: PropertyKey, entry: any) => Buffer.byteLength(String(key)) + Buffer.byteLength(JSON.stringify(entry) ?? '');
    const sizes = new Map<PropertyKey, number>(Object.entries(target).map(([key, entry]) => [key, sizeOf(key, entry)]));
    let bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    if (bytes > 8_388_608) throw new ApiError(422, 'validation', 'Macro variable state exceeds its size limit.');
    return new Proxy(target, {
        set(object, key, entry) {
            const size = sizeOf(key, entry);
            if (bytes - (sizes.get(key) ?? 0) + size > 8_388_608) { frame.limitExceeded = true; throw new Error('Macro variable state exceeded its size limit.'); }
            bytes += size - (sizes.get(key) ?? 0); sizes.set(key, size);
            Object.defineProperty(object, key, { value: entry, writable: true, configurable: true, enumerable: true });
            return true;
        },
        deleteProperty(object, key) { bytes -= sizes.get(key) ?? 0; sizes.delete(key); return Reflect.deleteProperty(object, key); },
    });
}

/** script.js loads this slider independently of provider/model token budgets. */
export function sourceRawMaxContext(settings: Record<string, unknown>) {
    return settings.max_context === undefined ? 2048 : parseInt(String(settings.max_context));
}

export function sourceMaxContext(settings: Record<string, unknown>) {
    let limit = sourceRawMaxContext(settings);
    if (settings.main_api === 'novel') {
        const model = textProviderModel(settings);
        if (/clio|kayra|erato/.test(model)) limit = Math.min(limit, 8192);
        if (model.includes('kayra') && settings._novelTier === 1) limit = Math.min(limit, 4096);
        if (model.includes('erato')) limit -= 10;
    }
    return limit;
}

/** One isolated evaluation frame shared by all parts of a single prompt. */
export function createMacroContext(session: any, character: any, chat: any, { type = 'normal', input = '', overrides = {}, characterId = '', chatId = '', nativeContext = {}, extensionPrompts, macroChat = null, macroGlobals, preview = false, extensions = [], groupContext = null, scriptMacros, sourceIgnoredMessages, stageUserInput }: Record<string, any> = {}) {
    const ignore = Symbol.for('ignore');
    const sourceIndices = new WeakMap<object, number>();
    const sourceOffset = Object.hasOwn(chat[0] ?? {}, 'chat_metadata') ? 1 : 0;
    const initialIgnored: number[] = [];
    for (let index = sourceOffset; index < chat.length; index++) {
        const row = chat[index];
        if (!row || typeof row !== 'object') continue;
        // The staged user is new control input, not a stored source row. In a
        // regenerate turn its index can reuse a deleted reply's transient mark.
        if (!(stageUserInput && index === chat.length - 1)) sourceIndices.set(row, index - sourceOffset);
        if (row.extra?.[ignore]) initialIgnored.push(index - sourceOffset);
    }
    let ignoredMessages = new Set<number>(sourceIgnoredMessages ?? initialIgnored);
    const settings = session.settings;
    const power = settings.power_user ?? {};
    const metadata = clone(chat[0]?.chat_metadata);
    // A staged greeting supplies its own globals and publishes against its own disk baseline.
    const live = !macroGlobals && session.directories?.root && fs.existsSync(path.join(session.directories.root, 'settings.json')) ? readSettings(session.directories) : settings;
    let originalGlobals = clone(macroGlobals ?? live.extension_settings?.variables?.global);
    const userName = String(session.userName || 'User');
    const characterName = groupContext?.characterName ?? (groupContext && groupContext.characterIndex === undefined ? '' : String(character.name || 'Character'));
    const mainApi = String(settings.main_api ?? 'openai');
    const completion = mainApi === 'openai';
    const frame = {
        operations: 0, generatedCharacters: 0, warnings: [], limitExceeded: false,
        localDirty: false, globalDirty: false,
        scriptMacros,
        userName, userAvatar: String(settings.user_avatar ?? ''), characterName, mainApi,
        chatId, characterId, chat: (macroChat ?? chat).filter((message: any) => typeof message?.mes === 'string').map(clone),
        metadata, extensions, extensionPrompts: clone(extensionPrompts ?? nativeContext.extensionPrompts),
        extensionSettings: { variables: { global: {} } }, bannedWords: [],
        authorNote: {
            default: settings.extension_settings?.note?.default,
            chara: (settings.extension_settings?.note?.chara ?? []).map((note: any) => ({ name: note.name, prompt: note.prompt })),
        },
        locale: nativeContext.locale ?? 'en', timeZone: nativeContext.timeZone,
        ui: { input: nativeContext.input ?? input, firstDisplayedMessageId: nativeContext.firstDisplayedMessageId, isMobile: nativeContext.isMobile ?? true },
        now: nativeContext.now,
        lastGenerationType: preview ? nativeContext.lastGenerationType ?? '' : type,
        maxContext: completion ? Number(settings.oai_settings?.openai_max_context ?? settings.max_context ?? 4096) : sourceMaxContext(settings),
        rawMaxContext: sourceRawMaxContext(settings),
        maxResponse: Number(overrides.maxTokens ?? (completion ? settings.oai_settings?.openai_max_tokens : undefined) ?? settings.amount_gen ?? (completion ? 300 : 80)),
        novel: mainApi === 'novel' ? { model_novel: typeof settings.nai_settings?.model_novel === 'string' ? settings.nai_settings.model_novel : 'clio-v1' } : undefined,
        model: String(overrides.model ?? (completion ? providerModel(settings.oai_settings ?? {}) : textProviderModel(settings))),
        oai: { openai_max_context: Number(settings.oai_settings?.openai_max_context ?? 4096), openai_max_tokens: Number(overrides.maxTokens ?? settings.oai_settings?.openai_max_tokens ?? settings.amount_gen ?? 300) },
        powerUser: {
            ...clone(power), experimental_macro_engine: power.experimental_macro_engine !== false,
            persona_description_position: Number(power.persona_description_position ?? 0) === 1 ? 0 : Number(power.persona_description_position ?? 0),
            persona_description_depth: Number(power.persona_description_depth ?? 2), persona_description_role: Number(power.persona_description_role ?? 0),
            prefer_character_prompt: power.prefer_character_prompt !== false, prefer_character_jailbreak: power.prefer_character_jailbreak !== false,
            instruct: { enabled: false, ...clone(power.instruct) }, context: clone(power.context), sysprompt: { enabled: true, ...clone(power.sysprompt) },
            reasoning: { ...defaultReasoningSettings, ...clone(power.reasoning) },
        },
        exampleParser: parseExampleIntoIndividual,
        characters: groupContext?.characters ? clone(groupContext.characters) : [{ ...clone(character), name: characterName, avatar: characterId ? `${characterId}.png` : '', data: clone(character) }],
        characterIndex: groupContext ? groupContext.characterIndex : 0,
        selectedGroup: groupContext?.group?.id ?? null,
        groups: groupContext?.group ? [clone(groupContext.group)] : [],
    };
    frame.metadata.variables = variableMap(metadata.variables, frame);
    frame.extensionSettings.variables.global = variableMap(originalGlobals, frame);
    return {
        frame,
        rememberSourceMessage<T extends object>(source: object, copy: T): T {
            const index = sourceIndices.get(source);
            if (index !== undefined) sourceIndices.set(copy, index);
            return copy;
        },
        isIgnoredMessage(message: object & { extra?: Record<symbol, unknown> }): boolean {
            const index = sourceIndices.get(message);
            return index === undefined ? !!message.extra?.[ignore] : ignoredMessages.has(index);
        },
        acknowledgeWorldInfoMacros(published: boolean, changes?: WorldInfoMacroChanges) {
            if (changes?.ignoredMessages !== undefined) ignoredMessages = new Set(changes.ignoredMessages);
            if (published) {
                if (frame.globalDirty) originalGlobals = clone(frame.extensionSettings.variables.global);
                frame.localDirty = false;
                frame.globalDirty = false;
            }
            if (changes?.globalsOriginalDigest && digest(originalGlobals) !== changes.globalsOriginalDigest) {
                throw new ApiError(409, 'conflict', 'Global macro variables changed outside the acknowledged World Info callback.');
            }
            for (const scope of ['chat', 'global'] as const) {
                const target = scope === 'chat' ? frame.metadata.variables : frame.extensionSettings.variables.global;
                for (const [key, value] of changes?.[scope] ?? []) {
                    if (value.length) target[key] = structuredClone(value[0]);
                    else delete target[key];
                }
            }
            if (changes?.globalsBaseline) originalGlobals = clone(changes.globalsBaseline);
        },
        expand: (text: any, options: Record<string, any> = {}) => evaluateNativeMacros(frame, String(text ?? ''), options),
        fields: () => inMacroFrame(frame, () => upstreamMacroScript.getCharacterCardFields()),
        examples: (text: any) => inMacroFrame(frame, () => upstreamMacroScript.parseMesExamples(text, false)),
        run: (callback: any) => inMacroFrame(frame, callback),
        effects: () => ({
            localDirty: frame.localDirty, globalDirty: frame.globalDirty,
            metadata: clone(frame.metadata), globals: clone(frame.extensionSettings.variables.global),
            originalGlobalDigest: digest(originalGlobals),
        }),
    };
}

/** Preview is dry-run; actual generations publish macro effects before dispatch. */
export function persistMacroEffects(session: any, chatPath: any, chat: any, effects: any) {
    if (!effects) return;
    let saved: Array<Record<string, any>> = [];
    if (effects.localDirty) {
        if (!chatPath || !fs.existsSync(chatPath)) throw new ApiError(409, 'conflict', 'Macro metadata needs an existing chat.');
        try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(chatPath));
            saved = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
            if (saved.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Invalid row');
            if (!saved.length || !Object.hasOwn(saved[0], 'chat_metadata')) saved.unshift({ chat_metadata: {} });
            if (saved.length && (!saved[0].chat_metadata || typeof saved[0].chat_metadata !== 'object' || Array.isArray(saved[0].chat_metadata))) throw new Error('Invalid metadata');
        } catch {
            throw new ApiError(422, 'storage', 'Macro metadata cannot be saved because the chat is unreadable.');
        }
    }
    if (effects.globalDirty) {
        const latest = readSettings(session.directories);
        const current = latest.extension_settings?.variables?.global ?? {};
        if (digest(current) !== effects.originalGlobalDigest) throw new ApiError(409, 'conflict', 'Global macro variables changed during prompt preparation. Inspect state before another attempt.');
        latest.extension_settings ??= {};
        latest.extension_settings.variables = { ...(latest.extension_settings.variables ?? {}), global: effects.globals };
        writeSettings(session.directories, latest);
    }
    if (effects.localDirty) {
        saved[0].chat_metadata = { ...(saved[0].chat_metadata ?? {}), ...effects.metadata };
        writeChat(chatPath, saved);
    }
    chat[0] ??= { chat_metadata: {} };
    chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), ...effects.metadata };
}

/** Use the card's ordered greetings unless the caller supplies a single replacement. */
export async function createMacroChat(session: any, character: any, characterId: string, chatId: string, firstMessage?: string, nativeContext: Record<string, any> = {}, extensions: Array<Record<string, any>> = [], assertCurrent?: () => void) {
    const publish = await prepareMacroChat(session, character, characterId, chatId, firstMessage, nativeContext, extensions);
    assertCurrent?.();
    return publish();
}

/** Evaluate without publication so a reviewed caller can recheck its full plan before committing. */
export async function prepareMacroChat(session: any, character: any, characterId: string, chatId: string, firstMessage?: string, nativeContext: Record<string, any> = {}, extensions: Array<Record<string, any>> = []) {
    const chatPath = resolveChatPath(session, characterId, chatId);
    if (fs.existsSync(chatPath)) throw new ApiError(409, 'conflict', 'Chat already exists.');
    assertChatIdle(session.handle, characterId, chatId, session.directories);
    const chat = [{ chat_metadata: { integrity: crypto.randomUUID() } }];
    const { runNativeText } = await import('./prompt.js');
    const result: any = await runNativeText(session, character, chat, { mode: 'greeting', text: firstMessage ?? character.first_mes,
        cardGreetings: firstMessage === undefined, type: '', characterId, chatId, nativeContext, extensions });
    // Evaluation yields. Recheck identity and admission before publishing any
    // computed effects; competing creators must not overwrite the winner.
    return () => {
        assertChatIdle(session.handle, characterId, chatId, session.directories);
        if (fs.existsSync(chatPath)) throw new ApiError(409, 'conflict', 'Chat already exists.');
        const effects = result.macroEffects;
        // As with generation preparation, global macro effects precede transcript
        // publication and are not rolled back by a later filesystem failure.
        try {
            const created = createChat(session, characterId, chatId, result.text, character.name, {
                metadata: effects.metadata, swipes: result.swipes, macroWarnings: result.warnings.macroWarnings, regexWarnings: result.warnings.regexWarnings,
                beforeWrite: () => persistMacroEffects(session, null, chat, { ...effects, localDirty: false }),
            });
            return { ...created, warnings: { ...result.warnings, macroStateChanges: { local: effects.localDirty, global: effects.globalDirty } } };
        } catch (error) {
            if (error instanceof ApiError) throw error;
            throw new ApiError(500, 'unknown', 'Chat creation could not be confirmed after macro preparation. Global variable changes may already be saved. Inspect the chat and variables before creating again.');
        }
    };
}
