import { checkWorldInfo, convertCharacterBook, WorldInfoBuffer } from './compat/engine.js';
import { getRegexedString } from './compat/regex.js';
import { configure } from './platform.js';
import { initializeAuthorNote, setFloatingPrompt, addPersonaDescriptionExtensionPrompt } from './compat/authors-note.js';
import { ApiError } from '../contract.js';
import { createMacroContext } from '../macros.js';
import { migrateGlobalRegex, nativeRegexPreset } from '../regex-runtime.js';
import { configureWorldInfoExternalActivationsGetter, configureWorldInfoMacroContext, emitWorldInfoActivated, emitWorldInfoExternalReset } from './loaded-callback.js';

const clone = (value: any) => JSON.parse(JSON.stringify(value));
/** Runs only inside the bounded prompt worker; source scanner settings cannot overlap. */
async function scan(session: any, character: any, chat: any, context: any, fields: any, options: any, direct?: { messages: string[]; maxContext: number; globalScanData?: Record<string, string> }) {
    const books = options._books ?? {};
    let primary = character.extensions?.world;
    if (Array.isArray(character.character_book?.entries) && (!primary || !books[primary])) {
        primary ||= `__embedded__:${options.characterId ?? ''}`;
        books[primary] = convertCharacterBook(clone(character.character_book));
        const currentCharacter = context.frame.characters[context.frame.characterIndex];
        currentCharacter.data.extensions ??= {};
        currentCharacter.data.extensions.world = primary;
    }
    let total = 0;
    for (const book of Object.values(books) as Array<Record<string, any>>) {
        book.entries = Object.fromEntries(Object.entries(book.entries).map(([id, entry]) => {
            const item = entry as Record<string, any>;
            if (!entry || typeof entry !== 'object' || typeof item.content !== 'string') throw new ApiError(422, 'validation', 'World Info entry requires an object and string content.');
            return [id, { ...item, uid: item.uid ?? item.id ?? id }];
        }));
        total += Object.keys(book.entries).length;
    }
    if (total > 20000) throw new ApiError(422, 'validation', 'World Info entry limit exceeded.');
    const extensionSettings = clone(session.extensionSettings);
    extensionSettings.disabledExtensions ??= [];
    extensionSettings.note ??= {};
    extensionSettings.regex = (extensionSettings.regex ?? []).map(migrateGlobalRegex).map((script: any) => ({ ...script, placement: Array.isArray(script.placement) ? script.placement : [], replaceString: String(script.replaceString ?? ''), trimStrings: script.trimStrings ?? [], substituteRegex: script.substituteRegex ?? 0 }));
    const frame = { context, books, characterId: options.characterId, settings: session.settings.world_info_settings, tokenizerModel: options._worldInfoTokenizerModel ?? 'gpt-3.5-turbo', countTokens: options.countTokens, extensionSettings, loops: 0, diagnostics: [], tagMap: session.settings.tag_map ?? {}, ...nativeRegexPreset(session.settings) };
    configure(frame, getRegexedString);
    initializeAuthorNote();
    setFloatingPrompt();
    const historyOverride = options.promptHistoryOverride;
    const omitHistory = historyOverride?.prompts?.length === 0;
    const floatingNote = context.frame.extensionPrompts['2_floating_prompt'];
    if (floatingNote && (omitHistory || historyOverride?.author_note !== undefined)) floatingNote.value = omitHistory ? '' : historyOverride.author_note;
    WorldInfoBuffer.externalActivations.clear();
    const previousTimed = JSON.stringify(context.frame.metadata.timedWorldInfo);
    const includeNames = session.settings.world_info_settings?.world_info_include_names !== false;
    const messages = direct?.messages ?? chat.filter((message: any) => typeof message?.mes === 'string')
        .map((message: any) => includeNames ? `${message.name ?? (message.is_user ? context.frame.userName : character.name)}: ${message.mes}` : message.mes).reverse();
    const quietPrompt = options.sourceQuietPrompt ?? (options.type === 'quiet' ? options.input : '');
    if (quietPrompt) context.frame.extensionPrompts.native_quiet_prompt = { value: quietPrompt, scan: true };
    const previousInput = context.frame.extensionPrompts.TEMP_USER_MESSAGE;
    if (options.temporaryUserInput) context.frame.extensionPrompts.TEMP_USER_MESSAGE = { value: options.input ?? '', scan: true };
    let result;
    const externalActivations = WorldInfoBuffer.externalActivations;
    configureWorldInfoExternalActivationsGetter(() => WorldInfoBuffer.externalActivations);
    configureWorldInfoMacroContext(context);
    try {
        const globalScanData: any = direct ? direct.globalScanData : {
            personaDescription: fields.persona ?? '', characterDescription: fields.description ?? '', characterPersonality: fields.personality ?? '',
            characterDepthPrompt: fields.charDepthPrompt ?? '', scenario: fields.scenario ?? '', creatorNotes: fields.creatorNotes ?? '', trigger: options.type,
        };
        result = await checkWorldInfo(messages, direct?.maxContext ?? context.frame.maxContext - context.frame.maxResponse, !!options.preview, globalScanData);
        if ((!options.preview || options.sourceDryRun) && WorldInfoBuffer.externalActivations !== externalActivations) await emitWorldInfoExternalReset();
        if (!options.preview && result.allActivatedEntries.size > 0) await emitWorldInfoActivated(Array.from(result.allActivatedEntries.values()));
    } finally {
        configureWorldInfoExternalActivationsGetter(undefined);
        configureWorldInfoMacroContext(undefined);
        WorldInfoBuffer.externalActivations.clear();
        delete context.frame.extensionPrompts.native_quiet_prompt;
        if (options.temporaryUserInput) {
            if (previousInput === undefined) delete context.frame.extensionPrompts.TEMP_USER_MESSAGE;
            else context.frame.extensionPrompts.TEMP_USER_MESSAGE = previousInput;
        }
    }
    if (previousTimed === undefined && (Object.values(context.frame.metadata.timedWorldInfo ?? {}) as Array<Record<string, any>>).every(value => Object.keys(value).length === 0)) delete context.frame.metadata.timedWorldInfo;
    if (!options.preview && previousTimed !== JSON.stringify(context.frame.metadata.timedWorldInfo)) context.frame.localDirty = true;
    return { result, frame, historyOverride, omitHistory };
}

/** Context calls already carry newest-first text and the entire scan budget. No prompt assembly. */
export async function evaluateWorldInfoPrompt(session: any, character: any, chat: any, options: any) {
    const context = createMacroContext(session, character, chat, options);
    const { result } = await scan(session, character, chat, context, undefined, options, options.direct);
    const { worldInfoBefore, worldInfoAfter, EMEntries, WIDepthEntries, ANBeforeEntries, ANAfterEntries, outletEntries } = result;
    return {
        prompt: {
            worldInfoString: worldInfoBefore + worldInfoAfter, worldInfoBefore, worldInfoAfter,
            worldInfoExamples: EMEntries, worldInfoDepth: WIDepthEntries,
            anBefore: ANBeforeEntries, anAfter: ANAfterEntries, outletEntries,
        },
        effects: options.preview ? undefined : context.effects(),
    };
}

export async function scanWorldInfo(session: any, character: any, chat: any, context: any, fields: any, options: any) {
    const { result, frame, historyOverride, omitHistory } = await scan(session, character, chat, context, fields, options);
    const includeInjections = options.sourceSkipWIAN !== true && options.sourceQuiet?.skipWIAN !== true;
    if (includeInjections) for (const [name, value] of Object.entries(result.outletEntries)) context.frame.extensionPrompts[`customWIOutlet_${name}`] = { value: value.join('\n') };
    if (includeInjections && historyOverride?.with_depth_entries !== false) for (const entry of result.WIDepthEntries) context.frame.extensionPrompts[`customDepthWI_${entry.depth}_${entry.role}`] = { value: entry.entries.join('\n'), position: 1, depth: entry.depth, scan: false, role: entry.role };
    if (!omitHistory) addPersonaDescriptionExtensionPrompt();
    const roles = ['system', 'user', 'assistant'];
    const note = context.frame.extensionPrompts['2_floating_prompt'];
    const authorNotes = note?.value ? [{ role: roles[note.role] ?? 'system', content: note.value, ...(note.position === 1 ? { injection_depth: note.depth ?? 4, injection_order: 100 } : { relativeToMain: note.position === 2 ? 'start' : 'end' }) }] : [];
    return {
        before: result.worldInfoBefore, after: result.worldInfoAfter,
        activated: [...result.allActivatedEntries].map(entry => `${entry.world}:${entry.uid}`),
        examples: result.EMEntries,
        depth: !includeInjections || historyOverride?.with_depth_entries === false ? [] : result.WIDepthEntries.map(entry => ({ role: roles[entry.role] ?? 'system', content: entry.entries.join('\n'), injection_depth: entry.depth ?? 4, injection_order: 100 })),
        authorNotes, warnings: frame.diagnostics,
    };
}
