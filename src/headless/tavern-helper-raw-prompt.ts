import { ApiError } from './contract.js';
import { upstreamMacroScript } from './macro-runtime/index.js';
import { messagePlacement, regex_placement } from './regex-runtime.js';
import { scanWorldInfo } from './world-info-runtime/index.js';
import { configurePromptRuntime, selected_group, substituteParamsExtended, sourceHelperImageParts, sourceImageDataURL, isImageInliningSupported } from './prompt-runtime/platform.js';
import { ChatCompletion, Message, MessageCollection, character_names_behavior, nativeChatDefaults } from './prompt-runtime/compat/engine.js';
import { NATIVE_RAW_PROMPT_DEFAULT_ORDER, NATIVE_REQUEST_INJECTION_PREFIX, type NativeRawPrompt } from './raw-prompt-input.js';
import type { ChatMessage, HeadlessSession } from './session.js';
import { resolveMessageBias } from './message-bias.js';

type RawCharacter = { name?: string; creator_notes?: string; extensions?: { depth_prompt?: { prompt?: string; depth?: number; role?: string }; [key: string]: unknown } };
type RawAssemblyOptions = { type: string; input?: string; stageUserInput?: boolean; temporaryUserInput?: boolean; skipRawUserInput?: boolean; rawUserInputIndex?: number; groupContext?: unknown; [key: string]: unknown };
 type ExtensionPrompt = { value?: string; position?: number; depth?: number; role?: number; scan?: boolean };
type RawPendingMessage = { role: string; content: string; id: string; name?: string; expand?: boolean; image?: string | string[] };
type RawMacroContext = {
    frame: {
        chat: ChatMessage[]; metadata: Record<string, unknown>; extensionPrompts: Record<string, ExtensionPrompt>;
        powerUser: { persona_description?: string; persona_description_position?: number; persona_description_depth?: number };
        userName: string; characterName: string; warnings: unknown[]; localDirty: boolean; globalDirty: boolean;
        exampleParser(text: string): Array<{ content: string; name?: string }>;
    };
    fields(): Record<string, string>; examples(text: string): string[]; expand(text: unknown): string;
    run<T>(callback: () => T): T; effects(): unknown;
    rememberSourceMessage<T extends object>(source: object, copy: T): T;
    isIgnoredMessage(message: ChatMessage): boolean;
};
type RawRegex = { apply(text: string, placement: number, options?: { isPrompt?: boolean; depth?: number }): string; warnings: unknown[] };

const ROLES = ['system', 'user', 'assistant'];
const KNOWN_EXTENSION_KEYS = ['1_memory', '2_floating_prompt', '3_vectors', '4_vectors_data_bank', 'chromadb', 'PERSONA_DESCRIPTION', 'QUIET_PROMPT', 'DEPTH_PROMPT'];

/** Raw generation uses source message containers, never preset ordering or token fitting. */
export async function assembleNativeRawPrompt(session: HeadlessSession, character: RawCharacter, chat: ChatMessage[], context: RawMacroContext, regex: RawRegex, plan: NativeRawPrompt, options: RawAssemblyOptions) {
    const skipRawUserInput = options.skipRawUserInput === true;
    const oai = { ...nativeChatDefaults, ...session.settings.oai_settings };
    const hasHistoryImages = plan.overrides?.chat_history?.prompts?.some(prompt => prompt.image !== undefined) ?? false;
    const hasOrderedImages = plan.ordered_prompts?.some(prompt => typeof prompt !== 'string' && Boolean(prompt.content) && prompt.image !== undefined) ?? false;
    const frame = { context, oai, regex, warnings: [], sourceImages: !!options.helperImage || hasHistoryImages || hasOrderedImages, sourceImageInlining: typeof options.helperImage === 'string' || hasHistoryImages || hasOrderedImages, mediaError: undefined as unknown };
    const manager = configurePromptRuntime(frame);
    const order = plan.ordered_prompts ?? NATIVE_RAW_PROMPT_DEFAULT_ORDER;
    const overrides = plan.overrides ?? {};
    const historyOverride = overrides.chat_history;
    const continued = options.type === 'continue' ? chat.at(-1) : undefined;
    if (options.type === 'continue' && (chat.length <= 1 || !continued || continued.is_user || continued.is_system
        || typeof continued.mes !== 'string' || Object.hasOwn(continued.extra ?? {}, 'tool_invocations'))) {
        throw new ApiError(409, 'conflict', 'The last message must be an assistant reply.');
    }
    let input = skipRawUserInput ? '' : options.input ?? '';
    let stagedMessage;
    if (options.stageUserInput && !skipRawUserInput) {
        const last = chat.at(-1);
        if (!last || !last.is_user || last.mes !== input) throw new ApiError(409, 'conflict', 'Staged user message changed before preparation.');
        context.frame.chat.pop();
    }
    if (!options.temporaryUserInput) input = context.expand(!skipRawUserInput && input === '' && !continued ? String(oai.send_if_empty ?? '').trim() : input);
    if (options.stageUserInput && !skipRawUserInput) {
        const text = regex.apply(input, regex_placement.USER_INPUT);
        const last = chat.at(-1);
        if (!last) throw new ApiError(409, 'conflict', 'Staged user message disappeared before preparation.');
        last.mes = text; last.swipes = [text];
        stagedMessage = last;
        context.frame.chat.push(structuredClone(last));
        input = text;
    }
    if (!skipRawUserInput && !options.temporaryUserInput) input = regex.apply(input, regex_placement.USER_INPUT, { isPrompt: true, depth: 0 });
    let helperGroupFields;
    if (options.helperGroupCharacter) {
        const source = options.helperGroupCharacter as RawCharacter;
        if (historyOverride?.prompts?.length !== 0) {
            const value = context.run(() => upstreamMacroScript.baseChatReplace(source.extensions?.depth_prompt?.prompt?.trim())) || '';
            const depth = source.extensions?.depth_prompt?.depth ?? 4;
            if (!Number.isInteger(depth) || depth < 0 || depth > 10_000) throw new ApiError(422, 'validation', 'Character depth prompt must have an integer depth in 0..10000.');
            const roleValue = source.extensions?.depth_prompt?.role;
            const role = typeof roleValue === 'number' && [0, 1, 2].includes(roleValue) ? roleValue : Math.max(0, ROLES.indexOf(roleValue ?? 'system'));
            context.frame.extensionPrompts.DEPTH_PROMPT = { value, position: 1, depth, scan: !!session.extensionSettings?.note?.allowWIScan, role };
        }
        helperGroupFields = {
            charDepthPrompt: context.run(() => upstreamMacroScript.baseChatReplace(source.extensions?.depth_prompt?.prompt?.trim())) || '',
            creatorNotes: context.run(() => upstreamMacroScript.baseChatReplace(source.creator_notes?.trim())) || '',
        };
    }
    const fields = context.fields();
    if (helperGroupFields) Object.assign(fields, helperGroupFields);
    for (const [key, field] of [['char_description', 'description'], ['char_personality', 'personality'], ['persona_description', 'persona'], ['scenario', 'scenario'], ['dialogue_examples', 'mesExamples']] as const) {
        if (Object.hasOwn(overrides, key)) fields[field] = overrides[key]!;
    }
    if (fields.charDepthPrompt && !options.helperGroupCharacter) {
        const depth = character.extensions?.depth_prompt?.depth ?? 4;
        if (!Number.isInteger(depth) || depth < 0 || depth > 10_000) throw new ApiError(422, 'validation', 'Character depth prompt must have an integer depth in 0..10000.');
        context.frame.extensionPrompts.DEPTH_PROMPT = { value: fields.charDepthPrompt, position: 1, depth, role: Math.max(0, ROLES.indexOf(character.extensions?.depth_prompt?.role ?? 'system')) };
    }
    // Source raw/named preparation resolves bias for its macro effects but does
    // not add the resulting assistant prefix to the caller's raw message plan.
    if (options.temporaryUserInput) resolveMessageBias(input, chat, session.settings.power_user ?? {}, context.expand);
    const preservedUserInput = skipRawUserInput && options.rawUserInputIndex !== undefined ? chat[options.rawUserInputIndex] : undefined;
    let stored = chat.filter((row, index) => row !== continued && (typeof row?.mes === 'string' || Object.hasOwn(row?.extra ?? {}, 'tool_invocations')) && !(options.stageUserInput && !skipRawUserInput && index === chat.length - 1) && (!row.is_system || Object.hasOwn(row.extra ?? {}, 'tool_invocations')));
    const historyLimit = plan.max_chat_history === 'all' ? undefined : plan.max_chat_history ?? options.maxChatHistory;
    if (options.temporaryUserInput && historyOverride?.prompts === undefined) stored = stored.map((row, index) => typeof row.mes === 'string'
        ? context.rememberSourceMessage(row, { ...row, mes: regex.apply(row.mes, row.is_user ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT, { isPrompt: true, depth: stored.length - index - 1 }).replace(/\r/g, '') }) : row);
    const selectStored = () => {
        const rows = options.temporaryUserInput ? stored.filter(row => !context.isIgnoredMessage(row)) : stored;
        return historyOverride?.prompts === undefined && historyLimit != null ? historyLimit === 0 ? [] : rows.slice(-historyLimit) : rows;
    };
    const scanHistory = historyOverride?.prompts?.filter(row => row.role !== 'system').map(row => ({ mes: row.content, is_user: row.role === 'user', name: row.role === 'user' ? context.frame.userName : context.frame.characterName })) ?? selectStored();
    const scanRows = continued ? [...scanHistory, continued] : scanHistory;
    const scanChat = input && !options.temporaryUserInput ? [...scanRows, { mes: input, is_user: true, name: context.frame.userName }] : scanRows;
    const worldInfo = await scanWorldInfo(session, character, scanChat, context, fields, { ...options, input, promptHistoryOverride: historyOverride });
    const blocks = context.examples(fields.mesExamples ?? '');
    if (overrides.dialogue_examples !== '') for (const entry of worldInfo.examples) {
        const parsed = context.examples(context.expand(entry.content));
        if (entry.position === 0) blocks.unshift(...parsed); else blocks.push(...parsed);
    }
    const examples = blocks.flatMap((example: string) => context.run(() => context.frame.exampleParser(upstreamMacroScript.substituteParams(example))));
    const completion = new ChatCompletion();
    // Native source containers use a zero token handler. Raw requests retain every
    // selected row; context budgeting is audited separately, never guessed here.
    completion.setTokenBudget(0, 0);
    const create = async (role: string, content: string, id: string, name?: string, promptImages?: string | string[]) => {
        const message = await Message.createAsync(role, content, id);
        if (promptImages !== undefined && isImageInliningSupported()) {
            const images = Array.isArray(promptImages) ? promptImages : [promptImages];
            const parts = [];
            for (const image of images) {
                const url = await message.compressImage(await sourceImageDataURL(image));
                parts.push({ type: 'image_url', image_url: { url, detail: oai.inline_image_quality || 'auto' } });
            }
            message.content = [{ type: 'text', text: content }, ...parts];
        }
        if (id === 'user_input') {
            if (Array.isArray(options.helperImage) && (hasInput || hasHistory)) message.content = [{ type: 'text', text: content }, ...await sourceHelperImageParts(options.helperImage)];
            else if (typeof options.helperImage === 'string' && (hasInput || hasHistory && isImageInliningSupported())) {
                // Raw packing has no token budget; addImage's local token audit must not consume it.
                const url = await message.compressImage(await sourceImageDataURL(options.helperImage));
                message.content = [{ type: 'text', text: content }, { type: 'image_url', image_url: { url, detail: oai.inline_image_quality || 'auto' } }];
            }
        }
        if (name) await message.setName(name);
        return message;
    };
    const historyEntry = (row: ChatMessage, depth: number, id: string): RawPendingMessage => {
        const narrator = row.extra?.type === 'narrator';
        const role = narrator ? 'system' : row.is_user ? 'user' : 'assistant';
        const sourceText = row.mes.replace(/\r/g, '');
        const preserved = row === preservedUserInput && row.is_user;
        let content = preserved || options.temporaryUserInput ? sourceText : regex.apply(sourceText, messagePlacement(row), { isPrompt: true, depth });
        if (oai.names_behavior === character_names_behavior.CONTENT && !narrator
            || oai.names_behavior === character_names_behavior.DEFAULT && row.name !== context.frame.userName && (selected_group || row.force_avatar && !narrator)) content = `${row.name}: ${content}`;
        const name = oai.names_behavior === character_names_behavior.COMPLETION && row.name ? (manager.isValidName(row.name) ? row.name : manager.sanitizeName(row.name)) : undefined;
        return { role, content, id, name, expand: !preserved };
    };
    const materialize = (message: RawPendingMessage) => create(message.role, message.expand === false ? message.content : context.expand(message.content), message.id, message.name, message.image);
    const inputPosition = order.indexOf('user_input');
    const historyPosition = order.indexOf('chat_history');
    const hasInput = inputPosition !== -1;
    const hasHistory = historyPosition !== -1 && historyOverride?.prompts?.length !== 0;
    const contents: Record<string, string> = {
        world_info_before: overrides.world_info_before ?? worldInfo.before,
        persona_description: overrides.persona_description ?? (Number(context.frame.powerUser.persona_description_position ?? 0) === 0 ? fields.persona : ''),
        char_description: fields.description,
        char_personality: fields.personality,
        scenario: fields.scenario,
        world_info_after: overrides.world_info_after ?? worldInfo.after,
    };
    let historyCollection: MessageCollection | undefined;
    async function prepareHistory() {
        if (historyCollection) return historyCollection;
        const messages: Array<Message | RawPendingMessage> = [];
        if (historyOverride?.prompts) {
            for (const [index, row] of historyOverride.prompts.entries()) messages.push({ role: row.role, content: row.content, id: `override-${index}`, ...(row.image === undefined ? {} : { image: row.image }) });
        } else {
            const invocationIds = new Set<string>();
            const selectedStored = selectStored();
            for (const [index, row] of selectedStored.entries()) {
                if (context.isIgnoredMessage(row)) continue;
                if (Object.hasOwn(row.extra ?? {}, 'tool_invocations')) {
                    const invocations = row.extra.tool_invocations;
                    if (oai.function_calling !== true || !Array.isArray(invocations) || !invocations.length) invalidTool();
                    for (const invocation of invocations) {
                        if (!invocation || typeof invocation.id !== 'string' || !invocation.id || invocationIds.has(invocation.id) || typeof invocation.name !== 'string' || !invocation.name || typeof invocation.parameters !== 'string' || typeof invocation.result !== 'string') invalidTool();
                        invocationIds.add(invocation.id);
                    }
                    const call = await create('assistant', '', `tool-call-${index}`);
                    await call.setToolCalls(invocations, false, false);
                    messages.push(call);
                    for (const invocation of invocations) messages.push(await create('tool', invocation.result || '[No content]', invocation.id));
                    continue;
                }
                messages.push(historyEntry(row, selectedStored.length - index - 1, `history-${index}`));
            }
        }
        const newChatPrompt = oai.new_chat_prompt ? context.expand(oai.new_chat_prompt) : '';
        // Helper's raw/named path inspects the tail of its reverse-ordered
        // source history (the oldest selected row), then adds a literal filler
        // before history. It is not a history row for depth injection or macros.
        const sourceEmptyMessage = options.temporaryUserInput && !skipRawUserInput && !continued && messages[0]?.role === 'assistant' && oai.send_if_empty
            ? await create('user', oai.send_if_empty, 'emptyUserMessageReplacement') : undefined;
        if (!options.temporaryUserInput && !skipRawUserInput && !continued && messages.at(-1)?.role === 'assistant' && oai.send_if_empty) messages.push({ role: 'user', content: context.expand(oai.send_if_empty), id: 'emptyUserMessageReplacement' });
        // Source raw history counts the temporary user even when serialization will drop its empty content.
        if (!skipRawUserInput && !hasInput && (options.temporaryUserInput || input || options.helperImage)) messages.push({ role: 'user', content: input, id: 'user_input' });
        const reversed = messages.reverse();
        const injections = new Map<number, Array<{ role: string; content: string; extension: boolean }>>();
        const addInjection = (depth: number, role: string, content: string, extension = false) => {
            if (!content) return;
            if (!Number.isInteger(depth) || depth < 0 || depth > 10_000) throw new ApiError(422, 'validation', 'Raw prompt injection depth must be an integer in 0..10000.');
            const entries = injections.get(depth) ?? [];
            entries.push({ role, content, extension }); injections.set(depth, entries);
        };
        const extensionPrompts = context.frame.extensionPrompts;
        const note = extensionPrompts['2_floating_prompt'];
        if (note?.value) addInjection(note.depth ?? 4, ROLES[note.role ?? 0] ?? 'system', note.value);
        const power = context.frame.powerUser;
        if (power.persona_description && power.persona_description_position === 4) addInjection(power.persona_description_depth ?? 2, 'system', power.persona_description);
        if (historyOverride?.with_depth_entries !== false) for (const entry of worldInfo.depth) addInjection(entry.injection_depth, entry.role, entry.content);
        const promptKeys = Object.keys(extensionPrompts);
        // Source rolePrompts keep caller/named injections before unknown
        // BEFORE_PROMPT/IN_PROMPT entries, then the sorted IN_CHAT getter.
        for (const key of promptKeys) {
            const value = extensionPrompts[key];
            if (!value?.value || value.position !== 1 || key === '2_floating_prompt' || /^customDepthWI(?:-\d+-\d+|_\d+_\d+)$/.test(key)) continue;
            // Data-only native extension prompts always have a finite depth.
            if (value.depth === undefined || value.role === undefined) throw new ApiError(422, 'unsupported', 'Raw in-chat extension prompts require explicit depth and role.');
            if (key.startsWith(NATIVE_REQUEST_INJECTION_PREFIX)) addInjection(value.depth, ROLES[value.role] ?? 'system', value.value);
        }
        for (const key of promptKeys) {
            const value = extensionPrompts[key];
            if (value?.value && [0, 2].includes(value.position ?? -1) && !KNOWN_EXTENSION_KEYS.includes(key)) addInjection(value.depth || 0, ROLES[value.role ?? 0] ?? 'system', value.value);
        }
        for (const key of promptKeys.sort()) {
            const value = extensionPrompts[key];
            if (!value?.value || value.position !== 1 || key.startsWith(NATIVE_REQUEST_INJECTION_PREFIX) || key === '2_floating_prompt' || /^customDepthWI(?:-\d+-\d+|_\d+_\d+)$/.test(key)) continue;
            addInjection(value.depth!, ROLES[value.role!] ?? 'system', value.value, true);
        }
        let inserted = 0;
        for (const depth of [...injections.keys()].sort((a, b) => a - b)) {
            const entries = injections.get(depth)!;
            const roleMessages = [];
            for (const role of ROLES) {
                const blocks: string[][] = [[], []];
                for (const entry of entries) if (entry.role === role) blocks[entry.extension ? 1 : 0].push(entry.extension ? entry.content.trim() : entry.content);
                const extension = blocks[1].join('\n');
                const content = [blocks[0].join('\n'), extension ? context.expand(extension) : ''].filter(Boolean).map(block => block.trim()).join('\n');
                if (content) roleMessages.push({ role, content, id: `injection-${depth}-${role}` });
            }
            reversed.splice(depth + inserted, 0, ...roleMessages);
            inserted += roleMessages.length;
        }
        historyCollection = new MessageCollection('chat_history');
        if (oai.new_chat_prompt) historyCollection.add(await create('system', newChatPrompt, 'newMainChat'));
        if (sourceEmptyMessage) historyCollection.add(sourceEmptyMessage);
        // All getters run before source history-order message expansion.
        for (const message of reversed.reverse()) historyCollection.add('id' in message ? await materialize(message) : message);
        return historyCollection;
    }
    for (const [index, item] of order.entries()) {
        let collection;
        if (typeof item !== 'string') {
            if (item.content) collection = new MessageCollection(`custom-${index}`, await create(item.role, item.content, `custom-${index}`, undefined, item.image));
        } else if (item === 'chat_history') {
            if (hasHistory && index === historyPosition) collection = await prepareHistory();
        } else if (item === 'user_input') {
            if (index === inputPosition && !skipRawUserInput && (input || !continued)) collection = new MessageCollection('user_input', await create('user', input, 'user_input'));
        } else if (item === 'dialogue_examples') {
            if (overrides.dialogue_examples !== '') {
                collection = new MessageCollection('dialogue_examples');
                for (const [exampleIndex, example] of examples.entries()) collection.add(await create('system', example.content, `example-${exampleIndex}`, example.name));
            }
        } else if (contents[item]) collection = new MessageCollection(item, await create('system', contents[item], item));
        if (collection) completion.add(collection);
    }
    if (!hasInput && !hasHistory && (input || options.helperImage)) completion.add(new MessageCollection('user_input', await create('user', input, 'user_input')));
    // A continuation target is control data, not replaceable or clipped history.
    // Keep it after caller ordering and depth injections, as in native preset assembly.
    if (continued && !context.isIgnoredMessage(continued)) {
        const controls = new MessageCollection('continue');
        controls.add(await materialize(historyEntry(continued, -1, 'continuePrefill')));
        if (!oai.continue_prefill) {
            const nudge = substituteParamsExtended(oai.continue_nudge_prompt, { lastChatMessage: continued.mes.trim() }, undefined);
            if (nudge) controls.add(await create('system', nudge, 'continueNudge'));
        }
        completion.add(controls);
    }
    if (oai.squash_system_messages) await completion.squashSystemMessages();
    const messages = completion.getChat();
    if (frame.mediaError) throw frame.mediaError;
    return {
        messages, prompt: messages, segments: (oai.squash_system_messages ? [completion.getMessages()] : completion.getMessages().getCollection()).map((collection: MessageCollection) => ({ identifier: collection.identifier, messages: collection.getChat() })), stagedMessage,
        macroEffects: context.effects(),
        warnings: {
            rawPrompt: true, promptManagerOrdering: false, sourcePromptAssembly: false, sourceStringAssembly: false,
            promptManagerPresets: false, instructMode: false, advancedMacros: false, upstreamMacroEngine: true,
            extensionPrompts: true, groupChats: Boolean(options.groupContext), swipes: true,
            worldInfoActivated: worldInfo.activated, worldInfoScanner: true, worldInfoWarnings: worldInfo.warnings,
            macroWarnings: context.frame.warnings, regexWarnings: regex.warnings,
            macroStateChanges: { local: context.frame.localDirty, global: context.frame.globalDirty }, promptAssemblyWarnings: [],
        },
    };
}
function invalidTool(): never { throw new ApiError(422, 'validation', 'A stored tool invocation is invalid. No model request was sent.'); }
