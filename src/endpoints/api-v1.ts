import fs from 'node:fs';
import { validateGenerationInput, validateNativeMacroContext } from '../headless/generation-input.js';
import { collectNativeHelperExtensionPrompts } from '../headless/tavern-helper-generation.js';
import { packageManagementEnabled, packageInventory, mutatePackages } from '../headless/package-management.js';
import { readExtensionUi, readExtensionSettings, saveExtensionSettings } from '../headless/extension-ui.js';
import { assertClientToolsProfile, claimClientToolBatch, claimClientToolCall, declineClientToolBatch, submitClientToolCallResult, submitClientToolResults } from '../headless/client-tools.js';
import { removeGroupGenerationBatch } from '../headless/group-activation.js';
import { readCharacterChatSnapshot } from '../headless/chat-snapshot.js';
import { readGroupChatSnapshot } from '../headless/group-management.js';
import { checkProviderStatus, invalidateProviderStatus, readProviderStatus } from '../headless/provider-status.js';
import { listCustomModels } from '../headless/provider.js';
import { vertexServiceAccount } from '../headless/provider-vertex.js';
import { mutateProxyPreset, readProxyPresets } from '../headless/proxy-presets.js';
import { acquireGenerationOwner } from '../headless/generation-owner.js';
import { cancelTavernHelperSlash, controlTavernHelperSlashDebug, executeTavernHelperSlash, readTavernHelperSlash, readTavernHelperSlashCatalog } from '../headless/tavern-helper-runtime.js';
import { decideTavernHelperBrowserGenerationConsent, approveTavernHelperBrowser, dispatchTavernHelperBrowser, inspectTavernHelperBrowser, readyTavernHelperBrowser, renewTavernHelperBrowser, startTavernHelperBrowser, stopTavernHelperBrowser } from '../headless/tavern-helper-browser.js';
import { abandonBrowserExecutionAdmission, readBrowserExecutionOwner } from '../headless/tavern-helper-browser-owner.js';

import express from 'express';

import { API_V1_VERSION, ApiError, asyncHandler, ensureRequestId, requireObject, requireSafeId, sendApiError } from '../headless/contract.js';
import { deleteCharacter, exportCharacter, importCharacter, replaceCharacterAvatar, saveCharacter } from '../headless/character-management.js';
import { createGroupChat, deleteGroup, deleteGroupChat, deleteGroupMessage, editGroupMessage, getGroup, listGroupChats, listGroups, loadGroupCharacters, readGroupChat, renderGroupChat, resolveGroupChat, saveGroup, selectGroupSwipe } from '../headless/group-management.js';
import { activePreset, activatePreset, deletePreset, editPresetPrompts, exportPreset, getDefaultPreset, getPreset, listPresets, savePreset, saveActivePreset, setInstructEnabled } from '../headless/presets.js';
import { publicConfiguration } from '../headless/redaction.js';
import { editPromptManager, readPromptManager, savePromptManager } from '../headless/prompt-manager.js';
import { chatSampling, readChatSampling, saveChatSampling, readGroupSampling, saveGroupSampling } from '../headless/chat-sampling.js';
import { applyPersonaContext, clearPersonaChatLock, deletePersona, listPersonas, readPersonaChatLock, readPersonaContext, savePersona, selectPersona } from '../headless/persona-management.js';
import { readChatAuthorNote, saveChatAuthorNote, readGroupAuthorNote, saveGroupAuthorNote } from '../headless/chat-author-note.js';
import { readCharacterAvatar, readPersonaAvatar, savePersonaAvatar } from '../headless/tavern-helper-avatars.js';
import { readNativeHelperCharacterBriefs } from '../headless/tavern-helper-character-history.js';
import {
    assertChatIdle,
    acknowledgeGeneration,
    abandonClientGeneration,
    getGenerationByClient,
    listGenerations,
    cancel,
    createGeneration,
    generationUrls,
    getGeneration,
    isTerminal,
    snapshot,
    subscribe,
} from '../headless/generation-store.js';
import { buildPrompt, listExtensions } from '../headless/prompt.js';
import { createMacroChat } from '../headless/macros.js';
import { renderedChatPage, mutateNativeMessage } from '../headless/message-text.js';
import { getRegexSettings, saveRegexSettings } from '../headless/regex-management.js';
import { readGlobalMacros, readLocalMacros, readMessageVariables, saveGlobalMacros, saveLocalMacros, saveMessageVariables } from '../headless/macro-management.js';
import { listWorldBooks, getWorldBook, saveWorldBook, deleteWorldBook, exportWorldBook, getWorldSettings, saveWorldSettings, getChatWorldBook, saveChatWorldBook } from '../headless/world-info-management.js';
import { areHeadlessPluginHooksEnabled, HEADLESS_HOOKS } from '../headless/plugin-runtime.js';
import { readTavernHelperScope, saveTavernHelperScope, migrateTavernHelperScope, transferTavernHelperLibraries } from '../headless/tavern-helper.js';
import { clearTavernHelperScriptLogs, emitTavernHelperRuntimeEvent, emitTavernHelperScriptButton, readTavernHelperScriptLogs, restartTavernHelperScript, setTavernHelperRuntimeMode, startTavernHelperRuntime, stopTavernHelperRuntime, tavernHelperRuntimeApi, readTavernHelperRuntimeMode, saveTavernHelperAudioSettings } from '../headless/tavern-helper-runtime.js';
import { readTavernHelperQuickReplyAutomation, armTavernHelperQuickReplyAutomation, stopTavernHelperQuickReplyAutomation, readTavernHelperQuickReplyButtons, executeTavernHelperQuickReplyButton, validateTavernHelperVariables } from '../headless/tavern-helper-runtime.js';
import { executeTavernHelperFunctionTool, getTavernHelperRuntime } from '../headless/tavern-helper-runtime.js';
import { readNativeAudioSettings, readNativeAudioPlaylist, saveNativeAudioPlaylist } from '../headless/tavern-helper-audio.js';
import { readNativeQuickReplySettings, writeNativeQuickReplySettings, type NativeQuickReplySettings } from '../headless/tavern-helper-quick-replies.js';
import { registerNativeAudioPlayer, readNativeAudioPlayerStatus, pollNativeAudioPlayer, ackNativeAudioPlayer, closeNativeAudioPlayer } from '../headless/tavern-helper-audio-transport.js';
import { registerNativeDisplaySurface, readNativeDisplaySurfaceStatus, pollNativeDisplaySurface, ackNativeDisplaySurface, closeNativeDisplaySurface, dispatchNativeDisplayCommand } from '../headless/tavern-helper-display-transport.js';
import { runGeneration } from '../headless/runtime.js';
import { runGroupGeneration } from '../headless/group-runtime.js';
import {
    createSession,
    deleteChat,
    isApiV1Enabled,
    listCharacters,
    listChats,
    renameChat,
    patchSettings,
    readCharacter,
    readCharacterSync,
    readChatPage,
    readSettings,
    resolveChatPath,
} from '../headless/session.js';
import { getConfigValue } from '../util.js';

export const router = express.Router();
function requireStringField(value: unknown, name: string): string {
    if (typeof value !== 'string') throw new ApiError(400, 'validation', `${name} must be a string.`);
    return value;
}


router.use((request, _response, next) => {
    if (!isApiV1Enabled()) {
        next(new ApiError(404, 'disabled', 'API v1 is disabled.'));
        return;
    }
    next();
});

router.get('/capabilities', (_request, response) => {
    const headlessPlugins = areHeadlessPluginHooksEnabled();
    response.json({
        version: API_V1_VERSION,
        enabled: true,
        auth: {
            cookieSession: !process.env.SILLYTAVERN_COMPANION_MODE,
            csrf: !process.env.SILLYTAVERN_COMPANION_MODE,
            bearerToken: !!process.env.SILLYTAVERN_COMPANION_MODE,
        },
        resources: {
            session: true,
            settingsRead: true,
            settingsPatch: true,
            characters: true,
            groups: true,
            groupManagement: true,
            groupChatPaging: true,
            groupChatSnapshot: true,
            groupChatRender: true,
            groupChatCreate: true,
            groupChatDelete: true,
            groupChatPreview: true,
            groupChatSampling: true,
            groupChatAuthorNote: true,
            groupChatSwipe: true,
            groupChatMessageDelete: true,
            groupChatMessageEdit: true,
            groupMessageVariables: true,
            characterCreate: true,
            characterEdit: true,
            characterDelete: true,
            characterImport: true,
            characterExport: true,
            characterAvatar: true,
            personas: true,
            personaDefaults: true,
            personaConnections: true,
            personaChatLockCleanup: true,
            personaContext: true,
            tavernHelperData: true,
            tavernHelperRuntime: true,
            tavernHelperAudio: true,
            tavernHelperAudioTransport: true,
            tavernHelperDisplayTransport: true,
            tavernHelperSlash: true,
            tavernHelperBrowserRuntime: true,
            presets: true,
            activeChatCompletionPreset: true,
            promptFieldOverrides: true,
            promptHistoryOverrides: true,
            rawPromptLifecycle: true,
            groupChatRawPrompt: true,
            textInstructSettings: true,
            chats: true,
            chatCreate: true,
            chatGreetingMacros: true,
            macroManagement: true,
            messageVariables: true,
            worldInfoManagement: true,
            renderedTranscript: true,
            nativeMessageFormatting: true,
            regexManagement: true,
            chatDelete: true,
            chatMutate: true,
            chatPaging: true,
            chatSnapshot: true,
            chatSampling: true,
            chatAuthorNote: true,
            chatRename: true,
            extensions: true,
            packageManagement: packageManagementEnabled(),
            extensionSettings: headlessPlugins,
            extensionUi: true,
            serverExtensionRuntime: true,
            serverPlugins: !!getConfigValue('enableServerPlugins', false, 'boolean'),
            providerCredentials: true,
            providerModels: true,
            providerStatus: true,
            proxyPresets: true,
            clientToolBatches: true,
            clientExtensionPrompts: true,
        },
        generation: {
            preview: true,
            previewRegenerate: true,
            previewContinue: true,
            normal: true,
            quiet: true,
            regenerate: true,
            continue: true,
            stream: true,
            pollingFallback: true,
            cancel: true,
            idempotency: true,
            overrides: true,
            usage: true,
            restoreAfterRestart: true,
            discovery: true,
            durableAdmission: true,
            acknowledgeUnknown: true,
            groupNormal: true,
            groupRegenerate: true,
            groupContinue: true,
        },
        providers: {
            chatCompletionsOpenAI: true,
            chatCompletionsOpenAICompatible: false,
            claudeMessages: true,
            googleAiStudio: true,
            otherChatCompletionSources: false,
            novelai: false,
            kobold: false,
            textgen: false,
            textCompletionSources: [],
            horde: false,
        },
        features: {
            basicMacros: true,
            advancedMacros: false,
            upstreamMacroEngine: true,
            macroVariables: true,
            nativeMacroContext: true,
            worldInfo: true,
            worldInfoScanner: true,
            personaAuthorNote: true,
            globalRegex: true,
            upstreamRegexPaths: true,
            scopedRegex: false,
            promptManagerPresets: false,
            promptManagerOrdering: true,
            sourcePromptAssembly: true,
            instructMode: false,
            textCompletionRequests: false,
            groupChats: false,
            swipes: true,
            toolCalling: false,
            images: false,
            audio: false,
            tts: false,
            embeddings: false,
            vectors: false,
            serverPlugins: !!getConfigValue('enableServerPlugins', false, 'boolean'),
            headlessPlugins,
            headlessHooks: headlessPlugins ? Object.values(HEADLESS_HOOKS) : [],
            webviewPluginShell: true,
            legacyWebView: true,
        },
    });
});

router.get('/package-management', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await packageInventory(request, createSession(request)));
}));
router.post('/package-management/install', asyncHandler(async (request, response) => {
    response.json(await mutatePackages(request, createSession(request), true));
}));
router.post('/package-management/bulk', asyncHandler(async (request, response) => {
    response.json(await mutatePackages(request, createSession(request), false));
}));

router.get('/session', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.setHeader('Cache-Control', 'no-store');
    response.json({
        handle: session.handle,
        userName: session.userName,
        accountsEnabled: getConfigValue('enableUserAccounts', false, 'boolean'),
        admin: request.user?.profile?.admin === true,
        csrfTokenUrl: '/csrf-token',
        authenticated: true,
    });
}));

router.get('/settings', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const settings = publicConfiguration(readSettings(session.directories));
    response.json({
        raw: settings,
        typed: {
            username: settings.username,
            main_api: settings.main_api,
            amount_gen: settings.amount_gen,
            max_context: settings.max_context,
            oai_settings: settings.oai_settings,
            textgenerationwebui_settings: settings.textgenerationwebui_settings,
            world_info_settings: settings.world_info_settings,
            power_user: settings.power_user,
            extension_settings: settings.extension_settings,
        },
    });
}));

router.patch('/settings', asyncHandler(async (request, response) => {
    const session = createSession(request);
    invalidateProviderStatus(session);
    const settings = patchSettings(session.directories, request.body);
    response.json({ raw: publicConfiguration(settings) });
}));

router.get('/macro-variables/global', asyncHandler(async (request, response) => {
    response.json(readGlobalMacros(createSession(request)));
}));
router.get('/regex-settings', asyncHandler(async (request, response) => {
    response.json(getRegexSettings(createSession(request)));
}));
router.put('/regex-settings', asyncHandler(async (request, response) => {
    response.json(saveRegexSettings(createSession(request), request.body));
}));

router.get('/world-info', asyncHandler(async (request, response) => {
    response.json(listWorldBooks(createSession(request)));
}));
router.get('/world-info-settings', asyncHandler(async (request, response) => {
    response.json(getWorldSettings(createSession(request)));
}));
router.put('/world-info-settings', asyncHandler(async (request, response) => {
    response.json(saveWorldSettings(createSession(request), request.body));
}));
router.get('/world-info/:name', asyncHandler(async (request, response) => {
    response.json(getWorldBook(createSession(request), request.params.name));
}));
router.put('/world-info/:name', asyncHandler(async (request, response) => {
    response.json(saveWorldBook(createSession(request), request.params.name, request.body));
}));
router.delete('/world-info/:name', asyncHandler(async (request, response) => {
    response.json(deleteWorldBook(createSession(request), request.params.name, request.query.expectedRevision));
}));
router.get('/world-info/:name/export', asyncHandler(async (request, response) => {
    response.json(exportWorldBook(createSession(request), request.params.name));
}));
router.get('/chats/:chatId/world-info', asyncHandler(async (request, response) => {
    response.json(getChatWorldBook(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId));
}));
router.put('/chats/:chatId/world-info', asyncHandler(async (request, response) => {
    response.json(saveChatWorldBook(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId, request.body));
}));
router.put('/macro-variables/global', asyncHandler(async (request, response) => {
    response.json(saveGlobalMacros(createSession(request), request.body));
}));
router.get('/chats/:chatId/sampling', asyncHandler(async (request, response) => {
    response.json(readChatSampling(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId));
}));
router.put('/chats/:chatId/sampling', asyncHandler(async (request, response) => {
    response.json(saveChatSampling(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId, request.body));
}));
router.get('/chats/:chatId/author-note', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(readChatAuthorNote(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId));
}));
router.put('/chats/:chatId/author-note', asyncHandler(async (request, response) => {
    response.json(await saveChatAuthorNote(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId, request.body));
}));
router.get('/chats/:chatId/variables', asyncHandler(async (request, response) => {
    response.json(readLocalMacros(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId));
}));
router.put('/chats/:chatId/variables', asyncHandler(async (request, response) => {
    response.json(saveLocalMacros(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId, request.body));
}));
router.get('/chats/:chatId/messages/:index/variables', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(readMessageVariables(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId, request.params.index));
}));
router.put('/chats/:chatId/messages/:index/variables', asyncHandler(async (request, response) => {
    response.json(saveMessageVariables(createSession(request), requireSafeId(request.query.characterId, 'characterId'), request.params.chatId, request.params.index, request.body));
}));
router.get('/groups/:groupId/chats/:chatId/messages/:index/variables', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(readMessageVariables(createSession(request), request.params.groupId, request.params.chatId, request.params.index, 'group'));
}));
router.put('/groups/:groupId/chats/:chatId/messages/:index/variables', asyncHandler(async (request, response) => {
    response.json(saveMessageVariables(createSession(request), request.params.groupId, request.params.chatId, request.params.index, request.body, 'group'));
}));

// ---- narrowly scoped provider credentials; secret values are never returned ----

router.get('/presets/:kind', asyncHandler(async (request, response) => {
    response.json(listPresets(createSession(request), request.params.kind));
}));
router.get('/preset-settings/:kind', asyncHandler(async (request, response) => {
    response.json(activePreset(createSession(request), request.params.kind));
}));
router.put('/preset-settings/:kind', asyncHandler(async (request, response) => {
    response.json(saveActivePreset(createSession(request), request.params.kind, request.body));
}));

router.put('/instruct-mode', asyncHandler(async (request, response) => {
    response.json(setInstructEnabled(createSession(request), requireObject(request.body, 'Instruct mode input')));
}));
router.get('/presets/:kind/:name', asyncHandler(async (request, response) => {
    response.json(getPreset(createSession(request), request.params.kind, request.params.name));
}));
router.put('/presets/:kind/:name', asyncHandler(async (request, response) => {
    response.json(savePreset(createSession(request), request.params.kind, request.params.name, request.body));
}));
router.post('/presets/chat-completion/:name/prompts', asyncHandler(async (request, response) => {
    response.json(editPresetPrompts(createSession(request), request.params.name, request.body));
}));
router.delete('/presets/:kind/:name', asyncHandler(async (request, response) => {
    response.json(deletePreset(createSession(request), request.params.kind, request.params.name, request.query.expectedRevision));
}));
router.post('/presets/:kind/:name/activate', asyncHandler(async (request, response) => {
    response.json(activatePreset(createSession(request), request.params.kind, request.params.name, request.body));
}));
router.get('/presets/:kind/:name/export', asyncHandler(async (request, response) => {
    response.json(exportPreset(createSession(request), request.params.kind, request.params.name));
}));
router.get('/presets/:kind/:name/default', asyncHandler(async (request, response) => {
    response.json(getDefaultPreset(createSession(request), request.params.kind, request.params.name));
}));


router.get('/tavern-helper', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await readTavernHelperScope(createSession(request), {
        scope: request.query.scope,
        presetName: request.query.presetName,
        characterId: request.query.characterId,
    }));
}));

router.put('/tavern-helper', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'Tavern Helper data input');
    response.json(await saveTavernHelperScope(createSession(request), {
        scope: body.scope,
        presetName: body.presetName,
        characterId: body.characterId,
        data: body.data,
        expectedRevision: body.expectedRevision,
    }));
}));

router.post('/tavern-helper/scripts/transfer', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await transferTavernHelperLibraries(createSession(request), request.body));
}));

router.post('/tavern-helper/migrate', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'Tavern Helper migration input');
    response.json(await migrateTavernHelperScope(createSession(request), {
        scope: body.scope,
        presetName: body.presetName,
        characterId: body.characterId,
        expectedRevision: body.expectedRevision,
        expectedLegacyRevision: body.expectedLegacyRevision,
    }));
}));
router.use('/tavern-helper/quick-reply-settings', (_request, response, next) => { response.setHeader('Cache-Control', 'no-store'); next(); });
router.get('/tavern-helper/quick-reply-settings', asyncHandler(async (request, response) => {
    response.json(readNativeQuickReplySettings(createSession(request)));
}));
router.put('/tavern-helper/quick-reply-settings', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'Quick Reply settings input');
    if (Object.keys(input).some(key => key !== 'revision' && key !== 'settings')) throw new ApiError(400, 'validation', 'Unknown Quick Reply settings input field.');
    response.json(writeNativeQuickReplySettings(createSession(request), {
        revision: requireStringField(input.revision, 'revision'),
        settings: requireObject(input.settings, 'Quick Reply settings') as NativeQuickReplySettings,
    }));
}));

router.use('/tavern-helper/browser', (_request, response, next) => { response.setHeader('Cache-Control', 'no-store'); next(); });
router.get('/tavern-helper/browser/plan', asyncHandler(async (request, response) => {
    response.json(await inspectTavernHelperBrowser(createSession(request), request.query));
}));
router.put('/tavern-helper/browser/grant', asyncHandler(async (request, response) => {
    response.json(await approveTavernHelperBrowser(createSession(request), request.body));
}));
router.get('/tavern-helper/browser/owner', asyncHandler(async (request, response) => {
    const admissionId = request.query.admissionId;
    if (admissionId !== undefined && typeof admissionId !== 'string') throw new ApiError(400, 'validation', 'admissionId must be text.');
    response.json({ owner: readBrowserExecutionOwner(createSession(request), admissionId) });
}));
router.post('/tavern-helper/browser/start', asyncHandler(async (request, response) => {
    response.json(await startTavernHelperBrowser(createSession(request), request.body, request));
}));
router.post('/tavern-helper/browser/ready', asyncHandler(async (request, response) => {
    response.json(readyTavernHelperBrowser(createSession(request), request.body));
}));
router.post('/tavern-helper/browser/renew', asyncHandler(async (request, response) => {
    response.json(renewTavernHelperBrowser(createSession(request), request.body));
}));
router.post('/tavern-helper/browser/stop', asyncHandler(async (request, response) => {
    response.json(stopTavernHelperBrowser(createSession(request), request.body));
}));
router.post('/tavern-helper/browser/generation/consent/prepare', asyncHandler(async (request, response) => {
    response.json(await decideTavernHelperBrowserGenerationConsent(createSession(request), request.body, 'prepare'));
}));
router.post('/tavern-helper/browser/generation/consent/decide', asyncHandler(async (request, response) => {
    response.json(await decideTavernHelperBrowserGenerationConsent(createSession(request), request.body, 'decide'));
}));
router.post('/tavern-helper/browser/abandon', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'Browser admission abandonment');
    response.json(abandonBrowserExecutionAdmission(createSession(request), { admissionId: body.admissionId }));
}));
router.post('/tavern-helper/browser/requests', asyncHandler(async (request, response) => {
    response.json(await dispatchTavernHelperBrowser(createSession(request), request.body));
}));

router.get('/tavern-helper/runtime', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(tavernHelperRuntimeApi(createSession(request)));
}));
router.post('/tavern-helper/runtime/variables/validate', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(validateTavernHelperVariables(createSession(request), request.body));
}));
router.post('/tavern-helper/runtime/generations/:requestId/tool-batches/:batchId/execute', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await executeTavernHelperFunctionTool(createSession(request), request.params.requestId, request.params.batchId, request.body));
}));
router.get('/tavern-helper/runtime/quick-reply-buttons', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const queryText = (value: unknown, name: string) => value === undefined ? undefined : requireStringField(value, name);
    const selection = { characterId: queryText(request.query.characterId, 'characterId'), groupId: queryText(request.query.groupId, 'groupId'), chatId: queryText(request.query.chatId, 'chatId') };
    response.json(await readTavernHelperQuickReplyButtons(createSession(request), selection));
}));
router.post('/tavern-helper/runtime/quick-reply-buttons/execute', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await executeTavernHelperQuickReplyButton(createSession(request), request.body));
}));
router.get('/tavern-helper/runtime/quick-reply-automation', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.query.includePlan !== undefined && request.query.includePlan !== 'true' && request.query.includePlan !== 'false') throw new ApiError(400, 'validation', 'includePlan must be true or false.');
    response.json(await readTavernHelperQuickReplyAutomation(createSession(request), request.query.includePlan !== 'false'));
}));
router.post('/tavern-helper/runtime/quick-reply-automation/arm', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await armTavernHelperQuickReplyAutomation(createSession(request), request.body));
}));
router.post('/tavern-helper/runtime/quick-reply-automation/stop', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await stopTavernHelperQuickReplyAutomation(createSession(request), request.body));
}));

router.put('/tavern-helper/runtime/mode', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'Tavern Helper runtime mode input');
    response.json(await setTavernHelperRuntimeMode(createSession(request), {
        mode: body.mode,
        expectedRevision: body.expectedRevision,
        presetName: body.presetName,
        characterId: body.characterId,
        groupId: body.groupId,
        chatId: body.chatId,
        nativeContext: body.nativeContext,
    }, request));
}));

router.post('/tavern-helper/runtime/start', asyncHandler(async (request, response) => {
    response.json(await startTavernHelperRuntime(createSession(request), request.body, request));
}));

router.post('/tavern-helper/runtime/stop', asyncHandler(async (request, response) => {
    const body = requireObject(request.body ?? {}, 'Tavern Helper runtime stop input');
    response.json(await stopTavernHelperRuntime(createSession(request), body.executionId));
}));

router.post('/tavern-helper/runtime/reload', asyncHandler(async (request, response) => {
    response.json(await startTavernHelperRuntime(createSession(request), request.body, request));
}));

router.post('/tavern-helper/runtime/events', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'Tavern Helper runtime event input');
    if (typeof body.event !== 'string' || body.event.length === 0) throw new ApiError(400, 'validation', 'A runtime event name is required.');
    if (body.args !== undefined && !Array.isArray(body.args)) throw new ApiError(400, 'validation', 'Runtime event arguments must be an array.');
    const bound = ['executionId', 'selection', 'eventId'].some(key => Object.hasOwn(body, key));
    const binding = bound ? Object.fromEntries(['executionId', 'selection', 'eventId'].filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]])) : undefined;
    response.json(await emitTavernHelperRuntimeEvent(createSession(request), body.event, body.args ?? [], binding));
}));

router.post('/tavern-helper/runtime/scripts/:scriptKey/reload', asyncHandler(async (request, response) => {
    response.json(await restartTavernHelperScript(createSession(request), request.params.scriptKey));
}));
router.post('/tavern-helper/runtime/scripts/:scriptKey/buttons/:buttonName', asyncHandler(async (request, response) => {
    response.json(await emitTavernHelperScriptButton(createSession(request), request.params.scriptKey, request.params.buttonName, request.body));
}));

router.get('/tavern-helper/runtime/scripts/:scriptKey/logs', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(readTavernHelperScriptLogs(createSession(request), request.params.scriptKey));
}));
router.delete('/tavern-helper/runtime/scripts/:scriptKey/logs', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'Script log clear input');
    response.json(clearTavernHelperScriptLogs(createSession(request), request.params.scriptKey, body.logId));
}));
router.use('/tavern-helper/runtime/scripts/:scriptKey/slash', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
});
router.get('/tavern-helper/runtime/scripts/:scriptKey/slash', asyncHandler(async (request, response) => {
    response.json(readTavernHelperSlashCatalog(createSession(request), request.params.scriptKey));
}));
router.post('/tavern-helper/runtime/scripts/:scriptKey/slash', asyncHandler(async (request, response) => {
    response.status(202).json(executeTavernHelperSlash(createSession(request), request.params.scriptKey, request.body));
}));
router.get('/tavern-helper/runtime/scripts/:scriptKey/slash/:commandId', asyncHandler(async (request, response) => {
    response.json(readTavernHelperSlash(createSession(request), request.params.scriptKey, request.query.instanceId, request.params.commandId));
}));
router.post('/tavern-helper/runtime/scripts/:scriptKey/slash/:commandId/cancel', asyncHandler(async (request, response) => {
    response.json(cancelTavernHelperSlash(createSession(request), request.params.scriptKey, request.params.commandId, request.body));
}));
router.post('/tavern-helper/runtime/scripts/:scriptKey/slash/:commandId/debug', asyncHandler(async (request, response) => {
    response.json(controlTavernHelperSlashDebug(createSession(request), request.params.scriptKey, request.params.commandId, request.body));
}));

function requireAudioSelection(input: Record<string, unknown>) {
    const hasCharacter = Object.prototype.hasOwnProperty.call(input, 'characterId');
    const hasGroup = Object.prototype.hasOwnProperty.call(input, 'groupId');
    if (hasCharacter === hasGroup) throw new ApiError(400, 'validation', 'Select exactly one of characterId or groupId with chatId.');
    const targetKind = hasCharacter ? 'character' : 'group';
    const id = requireSafeId(hasCharacter ? input.characterId : input.groupId, hasCharacter ? 'characterId' : 'groupId');
    const chatId = requireSafeId(input.chatId, 'chatId');
    return { id, chatId, targetKind } as const;
}

router.use('/tavern-helper/audio', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
});
router.get('/tavern-helper/audio/settings', asyncHandler(async (request, response) => {
    response.json(readNativeAudioSettings(createSession(request)));
}));
router.put('/tavern-helper/audio/settings', asyncHandler(async (request, response) => {
    response.json(await saveTavernHelperAudioSettings(createSession(request), request.body));
}));
router.get('/tavern-helper/audio/playlist', asyncHandler(async (request, response) => {
    const { id, chatId, targetKind } = requireAudioSelection(request.query);
    response.json(readNativeAudioPlaylist(createSession(request), id, chatId, targetKind));
}));
router.put('/tavern-helper/audio/playlist', asyncHandler(async (request, response) => {
    const { id, chatId, targetKind } = requireAudioSelection(request.query);
    response.json(saveNativeAudioPlaylist(createSession(request), id, chatId, request.body, targetKind));
}));
router.get('/tavern-helper/audio/player', asyncHandler(async (request, response) => {
    response.json(readNativeAudioPlayerStatus(createSession(request)));
}));
router.post('/tavern-helper/audio/player', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const mode = readTavernHelperRuntimeMode(session).mode;
    if (mode !== 'native' && mode !== 'browser') throw new ApiError(409, 'conflict', 'Select native or browser runtime mode before attaching an audio player.');
    const input = requireObject(request.body, 'Audio player registration');
    const { id, chatId, targetKind } = requireAudioSelection(input);
    const settings = readNativeAudioSettings(session);
    const playlist = readNativeAudioPlaylist(session, id, chatId, targetKind);
    response.json(registerNativeAudioPlayer(session, input, { enabled: settings.enabled, bgm: settings.bgm, ambient: settings.ambient, bgmPlaylist: playlist.bgm, ambientPlaylist: playlist.ambient }));
}));
router.post('/tavern-helper/audio/player/poll', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const mode = readTavernHelperRuntimeMode(session).mode;
    if (mode !== 'native' && mode !== 'browser') throw new ApiError(409, 'conflict', 'Audio delivery stopped because runtime mode changed. Reconnect explicitly after selecting native or browser mode.');
    response.json(pollNativeAudioPlayer(session, request.body));
}));
router.post('/tavern-helper/audio/player/ack', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const mode = readTavernHelperRuntimeMode(session).mode;
    if (mode !== 'native' && mode !== 'browser') throw new ApiError(409, 'conflict', 'Audio acknowledgement rejected because runtime mode changed.');
    response.json(ackNativeAudioPlayer(session, request.body));
}));
router.delete('/tavern-helper/audio/player', asyncHandler(async (request, response) => {
    response.json(closeNativeAudioPlayer(createSession(request), request.body));
}));

router.get('/tavern-helper/display/surface', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(readNativeDisplaySurfaceStatus(createSession(request)));
}));
router.post('/tavern-helper/display/surface', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await registerNativeDisplaySurface(createSession(request), request.body));
}));
router.post('/tavern-helper/display/surface/poll', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await pollNativeDisplaySurface(createSession(request), request.body));
}));
router.post('/tavern-helper/display/surface/ack', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await ackNativeDisplaySurface(createSession(request), request.body));
}));
router.delete('/tavern-helper/display/surface', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(closeNativeDisplaySurface(createSession(request), request.body));
}));
router.post('/tavern-helper/display/commands', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await dispatchNativeDisplayCommand(createSession(request), request.body));
}));

router.get('/prompt-manager', asyncHandler(async (request, response) => {
    response.json(readPromptManager(createSession(request)));
}));

router.put('/prompt-manager', asyncHandler(async (request, response) => {
    response.json(savePromptManager(createSession(request), request.body));
}));

router.post('/prompt-manager/operations', asyncHandler(async (request, response) => {
    response.json(editPromptManager(createSession(request), request.body));
}));

router.use('/proxy-presets', (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
});
router.get('/proxy-presets', asyncHandler(async (request, response) => {
    response.json(readProxyPresets(createSession(request)));
}));
router.put('/proxy-presets/:presetId', asyncHandler(async (request, response) => {
    response.json(await mutateProxyPreset(createSession(request), request.params.presetId, request.body, 'save'));
}));
router.delete('/proxy-presets/:presetId', asyncHandler(async (request, response) => {
    response.json(await mutateProxyPreset(createSession(request), request.params.presetId, request.body, 'delete'));
}));
router.put('/proxy-presets/:presetId/credentials', asyncHandler(async (request, response) => {
    response.json(await mutateProxyPreset(createSession(request), request.params.presetId, request.body, 'setKey'));
}));
router.delete('/proxy-presets/:presetId/credentials', asyncHandler(async (request, response) => {
    response.json(await mutateProxyPreset(createSession(request), request.params.presetId, request.body, 'clearKey'));
}));

router.get('/provider-credentials', asyncHandler(async (request, response) => {
    const session = createSession(request);
    // Static loading would read configuration before the application sets its config path.
    const { readSecret, SECRET_KEYS } = await import('./secrets.js');
    response.json({
        openaiConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.OPENAI)),
        customConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.CUSTOM)),
        claudeConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.CLAUDE)),
        makersuiteConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.MAKERSUITE)),
        openrouterConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.OPENROUTER)),
        deepseekConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.DEEPSEEK)),
        xaiConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.XAI)),
        azureOpenaiConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.AZURE_OPENAI)),
        vertexaiConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.VERTEXAI)),
        vertexaiServiceAccountConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT)),
        perplexityConfigured: Boolean(readSecret(session.directories, SECRET_KEYS.PERPLEXITY)),
    });
}));

router.post('/provider-models', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const body = requireObject(request.body, 'Model catalog input');
    if (Object.keys(body).length) throw new ApiError(400, 'validation', 'Model discovery uses the saved custom-provider URL and credential and accepts no arguments.');
    response.json(await listCustomModels(createSession(request)));
}));

router.get('/provider-status', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await readProviderStatus(createSession(request)));
}));
router.post('/provider-status/check', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const input = requireObject(request.body, 'connection check');
    if (Object.keys(input).length) throw new ApiError(400, 'validation', 'Connection checks use the saved provider configuration and accept no arguments.');
    response.json(await checkProviderStatus(createSession(request)));
}));

router.put('/provider-credentials', asyncHandler(async (request, response) => {
    const session = createSession(request);
    // Static loading would read configuration before the application sets its config path.
    const { SECRET_KEYS, writeSecret } = await import('./secrets.js');
    const provider = request.body?.provider;
    const apiKey = request.body?.apiKey;
    const key = credentialKey(provider, SECRET_KEYS);
    if (!key) throw new ApiError(400, 'validation', 'Choose a supported provider credential ID.');
    const maxLength = provider === 'vertexai-service-account' ? 65_536 : 4096;
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0 || apiKey.length > maxLength) {
        throw new ApiError(400, 'validation', `apiKey must be a non-empty string up to ${maxLength} characters.`);
    }
    if (provider === 'vertexai-service-account') vertexServiceAccount(apiKey);
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    invalidateProviderStatus(session);
    writeSecret(session.directories, key, apiKey.trim());
    response.json({ saved: true, provider });
}));

router.delete('/provider-credentials/:provider', asyncHandler(async (request, response) => {
    const session = createSession(request);
    // Static loading would read configuration before the application sets its config path.
    const { SECRET_KEYS, SecretManager } = await import('./secrets.js');
    const key = credentialKey(request.params.provider, SECRET_KEYS);
    if (!key) throw new ApiError(400, 'validation', 'Choose a supported provider credential ID.');
    const manager = new SecretManager(session.directories);
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    invalidateProviderStatus(session);
    const keys = request.params.provider === 'vertexai' ? [key, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT] : [key];
    for (const storedKey of keys) {
        const entries = manager.getSecretState()[storedKey];
        if (Array.isArray(entries)) for (const entry of entries) manager.deleteSecret(storedKey, entry.id);
    }
    response.json({ deleted: true, provider: request.params.provider });
}));

function credentialKey(provider: any, keys: any) {
    if (provider === 'openai') return keys.OPENAI;
    if (provider === 'custom') return keys.CUSTOM;
    if (provider === 'claude') return keys.CLAUDE;
    if (provider === 'makersuite') return keys.MAKERSUITE;
    if (provider === 'openrouter') return keys.OPENROUTER;
    if (provider === 'deepseek') return keys.DEEPSEEK;
    if (provider === 'xai') return keys.XAI;
    if (provider === 'azure_openai') return keys.AZURE_OPENAI;
    if (provider === 'vertexai') return keys.VERTEXAI;
    if (provider === 'vertexai-service-account') return keys.VERTEXAI_SERVICE_ACCOUNT;
    if (provider === 'perplexity') return keys.PERPLEXITY;
    return null;
}

// ---- extension settings (scoped write, never raw settings) ----

router.get('/extensions/:extensionId/settings', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(readExtensionSettings(session, request.params.extensionId));
}));

router.patch('/extensions/:extensionId/settings', asyncHandler(async (request, response) => {
    if (!areHeadlessPluginHooksEnabled()) {
        throw new ApiError(403, 'disabled', 'Headless plugins are disabled; extension settings are read-only.');
    }
    const session = createSession(request);
    response.json(saveExtensionSettings(session, request.params.extensionId, request.body, request.get('If-Match')));
}));

// ---- characters & chats ----

router.get('/characters', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(await listCharacters(session));
}));

router.get('/groups', asyncHandler(async (request, response) => {
    response.json(await listGroups(createSession(request)));
}));

router.post('/groups', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const input = requireObject(request.body, 'group input');
    response.status(201).json(saveGroup(session, { groupId: input.groupId, group: input.group }));
}));

router.get('/groups/:groupId', asyncHandler(async (request, response) => {
    response.json(await getGroup(createSession(request), request.params.groupId));
}));

router.put('/groups/:groupId', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'group input');
    response.json(saveGroup(createSession(request), {
        groupId: request.params.groupId, group: input.group,
        expectedRevision: input.expectedRevision, create: false,
    }));
}));

router.delete('/groups/:groupId', asyncHandler(async (request, response) => {
    response.json(await deleteGroup(createSession(request), request.params.groupId,
        String(request.query.expectedRevision ?? ''), request.query.deleteChats === 'true'));
}));

router.get('/groups/:groupId/chats', asyncHandler(async (request, response) => {
    response.json(await listGroupChats(createSession(request), request.params.groupId));
}));

router.post('/groups/:groupId/chats', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'group chat input');
    response.status(201).json(await createGroupChat(createSession(request), request.params.groupId, input.chatId, input.expectedRevision));
}));

router.get('/groups/:groupId/chats/:chatId', asyncHandler(async (request, response) => {
    response.json(await readGroupChat(createSession(request), request.params.groupId, request.params.chatId, {
        limit: request.query.limit, before: request.query.before, after: request.query.after,
    }));
}));

router.get('/groups/:groupId/chats/:chatId/snapshot', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await readGroupChatSnapshot(createSession(request), request.params.groupId, request.params.chatId));
}));

router.post('/groups/:groupId/chats/:chatId/render', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'group display input');
    response.json(await renderGroupChat(createSession(request), request.params.groupId, request.params.chatId, {
        limit: input.limit, before: input.before, after: input.after, nativeContext: validateNativeMacroContext(input.nativeContext),
    }));
}));

router.delete('/groups/:groupId/chats/:chatId', asyncHandler(async (request, response) => {
    response.json(await deleteGroupChat(createSession(request), request.params.groupId, request.params.chatId, String(request.query.expectedRevision ?? '')));
}));

router.post('/groups/:groupId/chats/:chatId/swipe', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'group swipe input');
    response.json(await selectGroupSwipe(createSession(request), request.params.groupId, request.params.chatId, input.index, input.swipeId, input.expectedMessage));
}));

router.post('/groups/:groupId/chats/:chatId/messages/delete', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'group message deletion');
    response.json(await deleteGroupMessage(createSession(request), request.params.groupId, request.params.chatId, input.index, input.expectedMessage));
}));

router.post('/groups/:groupId/chats/:chatId/messages/edit', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'group message edit');
    response.json(await editGroupMessage(createSession(request), request.params.groupId, request.params.chatId, input.index, input.expectedMessage, input.text, validateNativeMacroContext(input.nativeContext)));
}));

router.get('/groups/:groupId/chats/:chatId/sampling', asyncHandler(async (request, response) => {
    response.json(await readGroupSampling(createSession(request), request.params.groupId, request.params.chatId));
}));
router.get('/groups/:groupId/chats/:chatId/author-note', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await readGroupAuthorNote(createSession(request), request.params.groupId, request.params.chatId));
}));
router.put('/groups/:groupId/chats/:chatId/author-note', asyncHandler(async (request, response) => {
    response.json(await saveGroupAuthorNote(createSession(request), request.params.groupId, request.params.chatId, request.body));
}));
router.put('/groups/:groupId/chats/:chatId/sampling', asyncHandler(async (request, response) => {
    response.json(await saveGroupSampling(createSession(request), request.params.groupId, request.params.chatId, request.body));
}));
router.post('/groups/:groupId/chats/:chatId/preview', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const input = validateGenerationInput({ ...requireObject(request.body, 'group preview input'), chatId: request.params.chatId });
    if (input.nativeToolRuntimeExecutionId) throw new ApiError(422, 'unsupported', 'Native ordinary tools are not configured for group previews.');
    if (input.type === 'quiet') throw new ApiError(422, 'unsupported', 'Quiet group preview is not supported.');
    if (input.promptOverrides) throw new ApiError(422, 'unsupported', 'Prompt field overrides are not configured for group preview.');
    const { group, chat } = await resolveGroupChat(session, request.params.groupId, input.chatId);
    const characters = await loadGroupCharacters(session, group);
    const characterIndex = characters.findIndex(character => character.avatar === `${input.characterId}.png`);
    if (characterIndex < 0) throw new ApiError(404, 'not_found', 'Character is not a group member.');
    const character = characters[characterIndex];
    if (input.type === 'normal' && input.input) chat.push({ name: session.userName, is_user: true, mes: input.input });
    const lastMessage = chat.at(-1);
    if (['regenerate', 'continue'].includes(input.type) && (chat.length <= 1 || !lastMessage || lastMessage.is_user || lastMessage.is_system || typeof lastMessage.mes !== 'string')) throw new ApiError(409, 'conflict', 'The last message must be an assistant reply.');
    if (input.type === 'continue') {
        const last = chat.at(-1);
        if (last.is_system || (last.original_avatar ? last.original_avatar !== character.avatar : last.name !== character.name)) {
            throw new ApiError(409, 'conflict', 'The selected member did not write the last reply.');
        }
    }
    if (input.type === 'regenerate') removeGroupGenerationBatch(chat);
    const built = await buildPrompt(session, character.data, chat, {
        type: input.type === 'regenerate' ? 'normal' : input.type, input: input.type === 'regenerate' ? '' : input.input, overrides: { ...chatSampling(chat), ...input.overrides },
        characterId: input.characterId, chatId: input.chatId, nativeContext: input.nativeContext, extensionPrompts: input.extensionPrompts,
        maxChatHistory: input.maxChatHistory,
        rawPrompt: input.rawPrompt,
        groupContext: { group, characters, characterIndex }, preview: true,
        stageUserInput: input.type === 'normal' && Boolean(input.input),
    });
    response.json({ messages: built.messages, prompt: built.prompt, segments: built.segments, warnings: built.warnings, providerRequest: publicConfiguration(built.providerRequest) });
}));

router.post('/groups/:groupId/chats/:chatId/generations', asyncHandler(async (request, response) => {
    const body = requireObject(request.body, 'group generation input');
    const groupId = requireSafeId(request.params.groupId, 'groupId');
    const input = validateGenerationInput({ ...body, characterId: groupId, chatId: request.params.chatId });
    if (input.promptOverrides) throw new ApiError(422, 'unsupported', 'Prompt field overrides are not configured for group generation.');
    if (input.tools?.length) throw new ApiError(422, 'unsupported', 'Client tool execution for groups is not configured.');
    if (input.type === 'quiet') throw new ApiError(422, 'unsupported', 'Quiet group generation is not supported.');
    const { prepareProviderSession } = await import('../headless/provider.js');
    const session = await prepareProviderSession(request);
    await resolveGroupChat(session, groupId, input.chatId);
    const nativeTools = input.nativeToolRuntimeExecutionId ? getTavernHelperRuntime(session).prepareOrdinaryFunctionTools(session, input, 'group') : undefined;
    const created = createGeneration({
        handle: session.handle, clientRequestId: body.clientRequestId, characterId: groupId,
        chatId: input.chatId, type: input.type, targetKind: 'group', requestIdentity: input,
        directories: session.directories,
    });
    if (!created.existing) {
        const detachedRequest = { user: request.user, session: request.session, ip: request.ip, headers: request.headers };
        void runGroupGeneration(detachedRequest, session, created.record, { ...input, groupId, ...nativeTools?.bind(created.record) }).finally(() => nativeTools?.dispose());
    }
    response.status(202).json({
        requestId: created.record.requestId, status: created.record.status, seq: created.record.seq,
        idempotent: created.existing, ...generationUrls(created.record.requestId),
    });
}));

router.post('/characters', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const input = requireObject(request.body, 'character input');
    response.status(201).json(await saveCharacter(session, { characterId: requireSafeId(input.characterId, 'characterId'), card: input.card }));
}));

router.post('/characters/import', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const input = requireObject(request.body, 'import input');
    const format = requireStringField(input.format, 'format');
    if (!['json', 'png', 'charx'].includes(format)) throw new ApiError(400, 'validation', 'format must be json, png or charx.');
    response.status(201).json(await importCharacter(session, {
        characterId: requireSafeId(input.characterId, 'characterId'),
        format: format as 'json' | 'png' | 'charx',
        dataBase64: requireStringField(input.dataBase64, 'dataBase64'),
    }));
}));

router.get('/characters/:characterId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const character = await readCharacter(session, request.params.characterId);
    response.json(character);
}));

router.put('/characters/:characterId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const input = requireObject(request.body, 'character input');
    response.json(await saveCharacter(session, {
        characterId: requireSafeId(request.params.characterId, 'characterId'), card: input.card,
        expectedRevision: input.expectedRevision === undefined ? undefined : requireStringField(input.expectedRevision, 'expectedRevision'), create: false,
    }));
}));

router.put('/characters/:characterId/avatar', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'character avatar input');
    response.json(await replaceCharacterAvatar(createSession(request), request.params.characterId, input.expectedRevision, input.dataBase64));
}));
router.get('/characters/:characterId/avatar', asyncHandler(async (request, response) => {
    const avatar = await readCharacterAvatar(createSession(request), request.params.characterId);
    response.setHeader('Content-Type', avatar.mimeType);
    response.setHeader('Content-Length', String(avatar.byteLength));
    response.setHeader('ETag', `"${avatar.revision}"`);
    response.send(avatar.bytes);
}));


router.get('/characters/:characterId/export', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(await exportCharacter(session, request.params.characterId, String(request.query.format ?? 'json')));
}));

router.delete('/characters/:characterId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    deleteCharacter(session, request.params.characterId, String(request.query.expectedRevision ?? ''), request.query.deleteChats === 'true');
    response.json({ deleted: true });
}));

router.get('/personas', asyncHandler(async (request, response) => {
    response.json(listPersonas(createSession(request)));
}));

router.post('/personas/context/resolve', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(await readPersonaContext(createSession(request), requireObject(request.body, 'Persona context')));
}));

router.post('/personas/context/activate', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const assertActive = () => {
        if (request.aborted || response.destroyed) throw new ApiError(409, 'conflict', 'Persona context request was disconnected. Inspect the context before retrying.');
    };
    response.json(await applyPersonaContext(createSession(request), requireObject(request.body, 'Persona context activation'), assertActive));
}));

router.get('/personas/chat-lock', asyncHandler(async (request, response) => {
    response.json(readPersonaChatLock(createSession(request), request.query.characterId, request.query.chatId));
}));

router.delete('/personas/chat-lock', asyncHandler(async (request, response) => {
    response.json(clearPersonaChatLock(createSession(request), request.query.characterId, request.query.chatId, request.query.expectedRevision));
}));

router.put('/personas/:personaId', asyncHandler(async (request, response) => {
    response.json(savePersona(createSession(request), request.params.personaId, requireObject(request.body, 'persona input')));
}));

router.post('/personas/:personaId/select', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'persona selection');
    response.json(selectPersona(createSession(request), request.params.personaId, String(input.expectedRevision ?? '')));
}));
router.get('/personas/:personaId/avatar', asyncHandler(async (request, response) => {
    const avatar = await readPersonaAvatar(createSession(request), request.params.personaId);
    response.setHeader('Content-Type', avatar.mimeType);
    response.setHeader('Content-Length', String(avatar.byteLength));
    response.setHeader('ETag', `"${avatar.revision}"`);
    response.send(avatar.bytes);
}));

router.put('/personas/:personaId/avatar', asyncHandler(async (request, response) => {
    const input = requireObject(request.body, 'persona avatar input');
    const avatar = await savePersonaAvatar(createSession(request), requireSafeId(request.params.personaId, 'personaId'), {
        expectedRevision: requireStringField(input.expectedRevision, 'expectedRevision'),
        expectedPersonaRevision: requireStringField(input.expectedPersonaRevision, 'expectedPersonaRevision'),
        dataBase64: requireStringField(input.dataBase64, 'dataBase64'),
    });
    const { bytes: _bytes, ...document } = avatar;
    response.json(document);
}));


router.delete('/personas/:personaId', asyncHandler(async (request, response) => {
    const query = request.query;
    const hasContext = ['characterId', 'chatId', 'expectedChatRevision'].some(key => Object.hasOwn(query, key));
    if (hasContext && !['characterId', 'chatId', 'expectedChatRevision'].every(key => Object.hasOwn(query, key))) {
        throw new ApiError(400, 'validation', 'Persona deletion requires characterId, chatId and expectedChatRevision together.');
    }
    response.json(deletePersona(createSession(request), request.params.personaId, String(query.expectedRevision ?? ''), hasContext ? {
        characterId: query.characterId, chatId: query.chatId, expectedRevision: query.expectedChatRevision,
    } : undefined));
}));

router.get('/characters/:characterId/chats', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(await listChats(session, request.params.characterId));
}));
router.get('/characters/:characterId/chats/history-brief', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const character = await readCharacter(session, request.params.characterId);
    const briefs = readNativeHelperCharacterBriefs(session, character.id, { name: character.name, avatar: character.avatar }, await listChats(session, character.id));
    response.setHeader('Cache-Control', 'no-store');
    response.json(briefs.map(({ ch_name: _name, avatar_url: _avatar, ...brief }) => brief));
}));

router.post('/characters/:characterId/chats', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const chatId = requireSafeId(request.body?.chatId, 'chatId');
    const firstMessage = typeof request.body?.firstMessage === 'string' ? request.body.firstMessage : '';
    const character = await readCharacter(session, request.params.characterId);
    assertChatIdle(session.handle, request.params.characterId, chatId, session.directories);
    const created = await createMacroChat(session, character.data, request.params.characterId, chatId,
        firstMessage || undefined, validateNativeMacroContext(request.body?.nativeContext), listExtensions(session), () => {
            if (readCharacterSync(session, request.params.characterId).revision !== character.revision) {
                throw new ApiError(409, 'conflict', 'The character changed during greeting preparation. Reload the card before creating a chat.');
            }
        });
    response.status(201).json(created);
}));

router.get('/chats/:chatId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const characterId = typeof request.query.characterId === 'string' ? request.query.characterId : '';
    requireSafeId(characterId, 'characterId');
    const chatPath = resolveChatPath(session, characterId, request.params.chatId);
    const paging = {
        limit: request.query.limit,
        before: request.query.before,
        after: request.query.after,
    };
    const page = request.query.render === 'true' ? await renderedChatPage(session, characterId, request.params.chatId, paging) : readChatPage(chatPath, paging);
    response.json({ characterId, chatId: request.params.chatId, ...page });
}));

router.get('/chats/:chatId/snapshot', asyncHandler(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const characterId = typeof request.query.characterId === 'string' ? request.query.characterId : '';
    response.json(readCharacterChatSnapshot(createSession(request), characterId, request.params.chatId));
}));

router.post('/chats/:chatId/messages', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const characterId = typeof request.body?.characterId === 'string' ? request.body.characterId : '';
    requireSafeId(characterId, 'characterId');
    const action = String(request.body?.action ?? 'append');
    assertChatIdle(session.handle, characterId, request.params.chatId, session.directories);
    const index = await mutateNativeMessage(session, characterId, request.params.chatId, {
        action,
        message: request.body?.message,
        index: request.body?.index,
        swipeId: request.body?.swipeId,
        nativeContext: validateNativeMacroContext(request.body?.nativeContext),
    });
    response.status(action === 'append' ? 201 : 200).json({ chatId: request.params.chatId, action, index });
}));
router.post('/chats/:chatId/render', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const characterId = requireSafeId(request.body?.characterId, 'characterId');
    const page = await renderedChatPage(session, characterId, request.params.chatId, {
        limit: request.body?.limit, before: request.body?.before, after: request.body?.after,
        nativeContext: validateNativeMacroContext(request.body?.nativeContext),
    });
    response.json({ characterId, chatId: request.params.chatId, ...page });
}));

router.delete('/chats/:chatId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const characterId = typeof request.query.characterId === 'string' ? request.query.characterId : '';
    requireSafeId(characterId, 'characterId');
    assertChatIdle(session.handle, characterId, request.params.chatId, session.directories);
    if (!deleteChat(session, characterId, request.params.chatId)) {
        throw new ApiError(404, 'not_found', 'Chat not found.');
    }
    response.json({ deleted: true, chatId: request.params.chatId, characterId });
}));

router.patch('/chats/:chatId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const characterId = typeof request.body?.characterId === 'string' ? request.body.characterId : '';
    const newChatId = typeof request.body?.newChatId === 'string' ? request.body.newChatId : '';
    requireSafeId(characterId, 'characterId');
    assertChatIdle(session.handle, characterId, request.params.chatId, session.directories);
    assertChatIdle(session.handle, characterId, newChatId, session.directories);
    const renamed = renameChat(session, characterId, request.params.chatId, newChatId);
    response.json(renamed);
}));

router.get('/extensions', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(listExtensions(session));
}));

// ---- generations ----

router.post('/generations/preview', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const input = validateGenerationInput(request.body);
    if (input.nativeToolRuntimeExecutionId) throw new ApiError(422, 'unsupported', 'Native ordinary tool preview is not configured; no tool predicates were evaluated.');
    assertClientToolsProfile(session, input);
    const character = await readCharacter(session, input.characterId);
    const chatPath = resolveChatPath(session, input.characterId, input.chatId);
    const { readChat } = await import('../headless/session.js');
    let chat = readChat(chatPath);
    const newChat = !chat.length && !fs.lstatSync(chatPath, { throwIfNoEntry: false });
    if (chat.length === 0) {
        chat = [{ chat_metadata: {} }, { name: character.name, is_user: false, mes: character.data.first_mes ?? '' }];
    }
    if (input.type === 'normal' && input.input) {
        chat.push({ name: session.userName, is_user: true, mes: input.input });
    }
    const lastMessage = chat.at(-1);
    if (['regenerate', 'continue'].includes(input.type) && (chat.length <= 1 || !lastMessage || lastMessage.is_user || lastMessage.is_system || typeof lastMessage.mes !== 'string')) throw new ApiError(409, 'conflict', 'The last message must be an assistant reply.');
    const macroChat = input.type === 'regenerate' ? [...chat] : null;
    if (input.type === 'regenerate' && chat.length > 1 && !lastMessage?.is_user) chat.pop();
    const collection = new AbortController();
    const cancelCollection = () => collection.abort();
    response.once('close', cancelCollection);
    let nativePrompts: Awaited<ReturnType<typeof collectNativeHelperExtensionPrompts>>;
    try {
        if (request.aborted || response.destroyed) collection.abort();
        nativePrompts = await collectNativeHelperExtensionPrompts(session, input, collection.signal, newChat);
        if (collection.signal.aborted) throw new ApiError(409, 'conflict', 'Prompt preview was disconnected during extension prompt collection.');
    } finally { response.off('close', cancelCollection); }
    const built = await buildPrompt(session, character.data, chat, {
        type: input.type, input: input.input, overrides: { ...chatSampling(chat), ...input.overrides },
        characterId: input.characterId, chatId: input.chatId, nativeContext: input.nativeContext, extensionPrompts: { ...nativePrompts, ...input.extensionPrompts }, preview: true,
        rawPrompt: input.rawPrompt,
        promptOverrides: input.promptOverrides,
        maxChatHistory: input.maxChatHistory,
        macroChat, stageUserInput: input.type === 'normal' && Boolean(input.input),
    });
    if (input.tools?.length) {
        built.providerRequest.tools = input.tools;
        built.providerRequest.tool_choice = 'auto';
    }
    response.json({
        messages: built.messages,
        prompt: built.prompt,
        segments: built.segments,
        warnings: built.warnings,
        providerRequest: publicConfiguration(built.providerRequest),
    });
}));

router.post('/generations', asyncHandler(async (request, response) => {
    const input = validateGenerationInput(request.body);
    const { prepareProviderSession } = await import('../headless/provider.js');
    const session = await prepareProviderSession(request);
    assertClientToolsProfile(session, input);
    const nativeTools = input.nativeToolRuntimeExecutionId ? getTavernHelperRuntime(session).prepareOrdinaryFunctionTools(session, input) : undefined;
    const created = createGeneration({
        handle: session.handle,
        clientRequestId: request.body.clientRequestId,
        characterId: input.characterId,
        chatId: input.chatId,
        type: input.type,
        requestIdentity: input,
        directories: session.directories,
    });
    if (!created.existing) {
        const detachedRequest = {
            user: request.user,
            session: request.session,
            ip: request.ip,
            headers: request.headers,
        };
        void runGeneration(detachedRequest as unknown as import('express').Request, session, created.record, { ...input, ...nativeTools?.bind(created.record) }).finally(() => nativeTools?.dispose());
    }
    response.status(202).json({
        requestId: created.record.requestId,
        status: created.record.status,
        seq: created.record.seq,
        idempotent: created.existing,
        ...generationUrls(created.record.requestId),
    });
    console.info('[api-v1] generation_accepted', JSON.stringify({ requestId: created.record.requestId }));
}));

router.get('/generations', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(listGenerations(session.handle, session.directories, {
        characterId: requireSafeId(request.query.characterId, 'characterId'),
        chatId: requireSafeId(request.query.chatId, 'chatId'),
        targetKind: request.query.targetKind === undefined ? 'character' : String(request.query.targetKind),
        before: String(request.query.before ?? ''), limit: Number(request.query.limit ?? 20),
        unresolvedOnly: request.query.unresolvedOnly === 'true',
    }));
}));
router.get('/generations/by-client/:clientRequestId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(snapshot(getGenerationByClient(request.params.clientRequestId, session.handle, session.directories)));
}));
router.post('/generations/by-client/:clientRequestId/abandon', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(abandonClientGeneration(session.handle, session.directories, request.params.clientRequestId,
        requireSafeId(request.body?.characterId, 'characterId'), requireSafeId(request.body?.chatId, 'chatId'),
        request.body?.targetKind === undefined ? 'character' : request.body.targetKind));
}));
router.post('/generations/:requestId/acknowledge', asyncHandler(async (request, response) => {
    const session = createSession(request);
    response.json(acknowledgeGeneration(getGeneration(request.params.requestId, session.handle, session.directories), request.body?.expectedSeq));
}));

router.post('/generations/:requestId/tool-batches/:batchId/:action', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const record = getGeneration(request.params.requestId, session.handle, session.directories);
    const actions: Record<string, any> = { claim: claimClientToolBatch, decline: declineClientToolBatch, results: submitClientToolResults };
    if (!Object.hasOwn(actions, request.params.action)) throw new ApiError(404, 'not_found', 'Unknown tool action.');
    response.json(actions[request.params.action](record, request.params.batchId, request.body));
}));
router.post('/generations/:requestId/tool-batches/:batchId/calls/:action', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const record = getGeneration(request.params.requestId, session.handle, session.directories);
    const actions: Record<string, any> = { attempt: claimClientToolCall, result: submitClientToolCallResult };
    if (!Object.hasOwn(actions, request.params.action)) throw new ApiError(404, 'not_found', 'Unknown tool call action.');
    response.json(actions[request.params.action](record, request.params.batchId, request.body));
}));

router.get('/generations/:requestId', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const record = getGeneration(request.params.requestId, session.handle, session.directories);
    response.json(snapshot(record));
}));

router.get('/generations/:requestId/events', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const record = getGeneration(request.params.requestId, session.handle, session.directories);
    const afterSeq = Number(request.query.afterSeq ?? request.headers['last-event-id'] ?? 0);
    const unsubscribe = subscribe(record, response, Number.isFinite(afterSeq) ? afterSeq : 0);
    request.on('close', () => {
        unsubscribe();
        console.info('[api-v1] sse_disconnected', JSON.stringify({ requestId: record.requestId, status: record.status }));
    });
}));

router.post('/generations/:requestId/cancel', asyncHandler(async (request, response) => {
    const session = createSession(request);
    const record = getGeneration(request.params.requestId, session.handle, session.directories);
    const changed = cancel(record, isTerminal(record.status) ? 'unknown' : 'requested');
    response.status(202).json({ outcome: record.cancelOutcome ?? 'unknown', changed, status: record.status });
}));

// ---- isolated extension UI asset snapshot (no static SPA routes) ----
router.get('/extensions/:extensionId/ui', asyncHandler(async (request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json(await readExtensionUi(createSession(request), request.params.extensionId));
}));

// The old same-origin executable shell exposed the host origin to extension code.
router.get('/extensions/*/shell', asyncHandler(async () => {
    throw new ApiError(410, 'unsupported', 'Use the isolated client extension host and the JSON UI snapshot endpoint.');
}));

router.use((error: any, request: any, response: any, _next: any) => sendApiError(response, ensureRequestId(request), error));

