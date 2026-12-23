import type { NativeTagImportPreview, NativeTagImportDecision } from '../slash-tag-import.js';

// Source-derived adapters for STOriginal/public/scripts. Serialized into the frame:
// keep all implementation dependencies inside this function.
export function installExtensionCompatibility(w: any, host: any) {
    const { unsupported } = host;
    // Legacy custom macro registry, scoped to this settings frame. Registration
    // does not install callbacks into the backend's isolated macro worker.
    // Keep storage inside this serialized function: private class fields can
    // compile to helpers outside it, which do not exist in the opaque iframe.
    const customMacros = new Map<string, string |((nonce: string) => string)>();
    const macroDescriptions = new Map<string, string>();
    class MacrosParser {
        static* [Symbol.iterator]() {
            for (const key of customMacros.keys()) yield { key, description: macroDescriptions.get(key) };
        }
        static get(key: string) { return customMacros.get(key); }
        static has(key: string) { return customMacros.has(key); }
        static registerMacro(key: string, value: any, description = '') {
            if (typeof key !== 'string') throw Error('Macro key must be a string');
            key = key.trim();
            if (!key) throw Error('Macro key must not be empty or whitespace only');
            if (key.startsWith('{{') || key.endsWith('}}')) throw Error('Macro key must not include the surrounding braces');
            if (typeof value !== 'string' && typeof value !== 'function') value = this.sanitizeMacroValue(value);
            customMacros.set(key, value);
            // Upstream preserves a previous description on an undescribed override.
            if (typeof description === 'string' && description) macroDescriptions.set(key, description);
        }
        static unregisterMacro(key: string) {
            if (typeof key !== 'string') throw Error('Macro key must be a string');
            key = key.trim();
            if (!key) throw Error('Macro key must not be empty or whitespace only');
            customMacros.delete(key); macroDescriptions.delete(key);
        }
        static populateEnv(env: any) {
            if (!env || typeof env !== 'object') return;
            for (const [key, value] of customMacros) env[key] = value;
        }
        static sanitizeMacroValue(value: any): string {
            if (typeof value === 'string') return value;
            if (value == null || value instanceof Promise || typeof value === 'function') return '';
            if (value instanceof Date) return value.toISOString();
            if (typeof value === 'object') return JSON.stringify(value);
            return String(value);
        }
    }
    const macros = {
        MacrosParser,
        getLastMessageId({ exclude_swipe_in_propress = true, filter = null }: any = {}) {
            const snapshot = host.getChatSnapshot?.();
            if (snapshot) {
                const chat = snapshot.chat;
                for (let i = chat.length - 1; i >= 0; i--) {
                    const message = chat[i];
                    if (exclude_swipe_in_propress && message.swipes && message.swipe_id >= message.swipes.length) continue;
                    if (!filter || filter(message)) return i;
                }
                return null;
            }
            const context = host.getContext?.();
            if (context?.groupId || context?.characterId !== undefined || context?.chat !== undefined) return unsupported('getLastMessageId (complete chat snapshot is not bound)');
            return null;
        },
        evaluateMacros: (...args: unknown[]) => typeof host.evaluateMacros === 'function'
            ? host.evaluateMacros(...args)
            : unsupported('evaluateMacros (upstream evaluation context is not bound)'),
        initMacros: () => unsupported('initMacros (upstream builtin registry and macro engine)'),
    };
    let identity: { handle: string; accountsEnabled: boolean; admin: boolean } | undefined;
    const requireIdentity = () => {
        if (!identity) return unsupported('user identity (authenticated session is not loaded)');
        return identity;
    };
    const user = {
        get accountsEnabled() { return requireIdentity().accountsEnabled; },
        isAdmin() { const value = requireIdentity(); return !value.accountsEnabled || value.admin; },
        getCurrentUserHandle() { const value = requireIdentity(); return value.accountsEnabled ? value.handle : 'default-user'; },
        setUserControls: async () => unsupported('setUserControls (server-owned account mode and upstream account UI)'),
    };
    Object.defineProperty(user, 'initialize', { value: async () => { identity = await host.request('user.identity', {}); } });
    const persona_description_positions = { IN_PROMPT: 0, AFTER_CHAR: 1, TOP_AN: 2, BOTTOM_AN: 3, AT_DEPTH: 4, NONE: 9 };
    // Source Author's Note scheduling; state stays local to the approved realm.
    let shouldWIAddPrompt = false, authorsNoteInit: Promise<void> | undefined;
    const publishAuthorNote = (value: boolean) => {
        shouldWIAddPrompt = value;
        host.publish?.('/scripts/authors-note.js', 'shouldWIAddPrompt', value);
    };
    const authorsNote = {
        NOTE_MODULE_NAME: '2_floating_prompt',
        metadata_keys: { prompt: 'note_prompt', interval: 'note_interval', depth: 'note_depth', position: 'note_position', role: 'note_role' },
        get shouldWIAddPrompt() { return shouldWIAddPrompt; },
        setFloatingPrompt() {
            const context = host.getContext?.();
            if (!context?.groupId && context?.characterId === undefined) { publishAuthorNote(false); return; }
            if (typeof host.getAuthorNoteSettings !== 'function' || typeof context.setExtensionPrompt !== 'function') return unsupported('setFloatingPrompt (chat-bound Author\'s Note injection)');
            const settings = host.getAuthorNoteSettings();
            const metadata = context.chatMetadata;
            const interval = metadata.note_interval ?? settings.defaultInterval ?? 1;
            // Preserve the source strict numeric special case, not string coercion.
            let count = interval === 1 ? 1 : 0;
            if (interval !== 1 && Array.isArray(context.chat)) for (const message of context.chat) if (message.is_user) count++;
            const counter = w.document?.querySelector('#extension_floating_counter');
            if (count <= 0 || interval <= 0) {
                context.setExtensionPrompt(authorsNote.NOTE_MODULE_NAME, '', -1, 10000);
                publishAuthorNote(false);
                if (counter) counter.textContent = '(disabled)';
                return;
            }
            const remaining = count >= interval ? count % interval : interval - count;
            const enabled = remaining == 0;
            const input = w.document?.querySelector('#extension_floating_prompt');
            let prompt = enabled ? input?.value ?? metadata.note_prompt ?? settings.default ?? '' : '';
            if (enabled && context.characterId !== undefined) {
                const avatar = context.characters[context.characterId]?.avatar;
                const name = avatar?.replace(/\.[^/.]+$/, '') ?? null;
                const note = settings.chara?.find((entry: any) => entry.name === name);
                if (note?.useChara) {
                    if (note.position === 1) prompt = note.prompt + '\n' + prompt;
                    else if (note.position === 2) prompt = prompt + '\n' + note.prompt;
                    else prompt = note.prompt;
                }
            }
            context.setExtensionPrompt(authorsNote.NOTE_MODULE_NAME, String(prompt), metadata.note_position ?? settings.defaultPosition ?? 1,
                metadata.note_depth ?? settings.defaultDepth ?? 4, settings.allowWIScan ?? false, metadata.note_role ?? settings.defaultRole ?? 0);
            publishAuthorNote(enabled);
            if (counter) counter.textContent = enabled ? '0' : String(remaining);
        },
        initAuthorsNote: () => {
            if (typeof host.request !== 'function') return unsupported('initAuthorsNote (authenticated client UI bridge is not bound)');
            authorsNoteInit ??= Promise.resolve(host.request('authorsNote.init', {})).then(() => undefined).catch((error: unknown) => {
                w.console?.error?.(`Author's Note initialization failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return authorsNoteInit;
        },
    };
    let parsedUA: any = null;
    const readSendOnEnter = () => {
        if (typeof host.getSendOnEnter !== 'function') return unsupported('send_on_enter (browser settings are not bound)');
        return host.getSendOnEnter();
    };
    const readMessageTokenCountEnabled = () => {
        if (typeof host.getMessageTokenCountEnabled !== 'function') return unsupported('message_token_count_enabled (browser settings are not bound)');
        const value = host.getMessageTokenCountEnabled();
        if (typeof value !== 'boolean') return unsupported('message_token_count_enabled (invalid browser setting)');
        return value;
    };
    const readTimestampModelIconEnabled = () => {
        if (typeof host.getTimestampModelIconEnabled !== 'function') return unsupported('timestamp_model_icon (browser settings are not bound)');
        const value = host.getTimestampModelIconEnabled();
        if (typeof value !== 'boolean') return unsupported('timestamp_model_icon (invalid browser setting)');
        return value;
    };
    const readChatScrollSetting = (name: 'auto_scroll_chat_to_bottom' | 'waifuMode') => {
        if (typeof host.getChatScrollSetting !== 'function') return unsupported(`${name} (browser settings are not bound)`);
        const value = host.getChatScrollSetting(name);
        if (typeof value !== 'boolean') return unsupported(`${name} (invalid browser setting)`);
        return value;
    };
    const readMediaDisplay = () => {
        if (typeof host.getMediaDisplaySetting !== 'function') return unsupported('media_display (browser settings are not bound)');
        const value = host.getMediaDisplaySetting();
        if (typeof value !== 'string') return unsupported('media_display (invalid browser setting)');
        return value;
    };
    const editorFields = { auto_save_msg_edits: 'autoSave', click_to_edit: 'clickToEdit', confirm_message_delete: 'confirmDelete', trim_spaces: 'trimSpaces' } as const;
    type EditorSetting = keyof typeof editorFields;
    const editorKeys = Object.keys(editorFields) as EditorSetting[];
    // Reasoning-only hosts have no editor snapshot. Never fall back after a bound editor read fails.
    const isEditorSetting = (name: PropertyKey): name is EditorSetting => Object.hasOwn(editorFields, name)
        && (name !== 'trim_spaces' || typeof host.getMessageEditSettings === 'function');
    const readMessageEditSetting = (name: EditorSetting) => {
        if (typeof host.getMessageEditSettings !== 'function') return unsupported(`${name} (browser settings are not bound)`);
        const settings = host.getMessageEditSettings();
        const value = settings[editorFields[name]];
        if (typeof value !== 'boolean') return unsupported(`${name} (invalid browser setting)`);
        return value;
    };
    const avatarSettingKeys = ['movingUI', 'movingUIState', 'zoomed_avatar_magnification'];
    const readAvatarSetting = (name: string) => {
        if (typeof host.getAvatarSetting !== 'function') return unsupported(`power_user.${name} (browser avatar settings are not bound)`);
        return host.getAvatarSetting(name);
    };
    const ross = {
        getParsedUA() {
            if (!parsedUA) { try { parsedUA = w.bowser.parse(w.navigator.userAgent); } catch { /* Upstream leaves failed/empty parsing uncached. */ } }
            return parsedUA;
        },
        isMobile: () => ['mobile', 'tablet'].includes(ross.getParsedUA()?.platform?.type),
        shouldSendOnEnter() {
            switch (readSendOnEnter()) {
                case -1: return false;
                case 0: return !ross.isMobile();
                case 1: return true;
            }
        },
        humanizeGenTime(total = 0) {
            let time = Math.floor((total || 0) / 1000);
            const seconds = time % 60; time = Math.floor(time / 60);
            const minutes = time % 60; time = Math.floor(time / 60);
            const hours = time % 24, days = Math.floor(time / 24);
            return `${days > 0 ? `${days} Days, ` : ''}${hours > 0 ? `${hours} Hours, ` : ''}${minutes > 0 ? `${minutes} Minutes, ` : ''}${seconds} Seconds`;
        },
        humanizedDateTime(timestamp = Date.now()) {
            const date = new Date(timestamp), pad = (n: number, size = 2) => String(n).padStart(size, '0');
            return `${pad(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}@${pad(date.getHours())}h${pad(date.getMinutes())}m${pad(date.getSeconds())}s${pad(date.getMilliseconds(), 3)}ms`;
        },
        getMessageTimeStamp: (timestamp = Date.now()) => new Date(timestamp).toISOString(),
        favsToHotswap: async () => {
            if (typeof host.favsToHotswap !== 'function') return unsupported('favsToHotswap (approved character navigation is not bound)');
            await host.favsToHotswap();
        },
    };
    const constants = {
        debounce_timeout: { quick: 100, short: 200, standard: 300, relaxed: 1000, extended: 5000 },
        IGNORE_SYMBOL: Symbol.for('ignore'),
        VIDEO_EXTENSIONS: ['mp4', 'avi', 'mov', 'wmv', 'flv', 'webm', '3gp', 'mkv', 'mpg'],
        GENERATION_TYPE_TRIGGERS: ['normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet'],
        inject_ids: {
            STORY_STRING: '__STORY_STRING__', QUIET_PROMPT: 'QUIET_PROMPT', DEPTH_PROMPT: 'DEPTH_PROMPT',
            DEPTH_PROMPT_INDEX: (index: number) => `DEPTH_PROMPT_${index}`, CUSTOM_WI_DEPTH: 'customDepthWI',
            CUSTOM_WI_DEPTH_ROLE: (depth: number, role: number) => `customDepthWI_${depth}_${role}`, CUSTOM_WI_OUTLET: (key: string) => `customWIOutlet_${key}`,
        },
        COMETAPI_IGNORE_PATTERNS: [
            'dall-e', 'dalle', 'midjourney', 'mj_', 'stable-diffusion', 'sd-', 'flux-', 'playground-v', 'ideogram', 'recraft-', 'black-forest-labs',
            '/recraft-v3', 'recraftv3', 'stability-ai/', 'sdxl', 'suno_', 'tts', 'whisper', 'runway', 'luma_', 'luma-', 'veo', 'kling_', 'minimax_video', 'hunyuan-t1',
            'embedding', 'search-gpts', 'files_retrieve', 'moderation',
        ],
        MEDIA_SOURCE: { API: 'api', UPLOAD: 'upload', GENERATED: 'generated', CAPTIONED: 'captioned' },
        MEDIA_DISPLAY: { LIST: 'list', GALLERY: 'gallery' },
        IMAGE_OVERSWIPE: { GENERATE: 'generate', ROLLOVER: 'rollover' },
        MEDIA_TYPE: {
            getFromMime: (mime: string) => mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : null,
            IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio',
        },
        MEDIA_REQUEST_TYPE: { IMAGE: 1, VIDEO: 2, AUDIO: 4 },
        SCROLL_BEHAVIOR: { NONE: 'none', KEEP: 'keep', ADJUST: 'adjust' },
        OVERSWIPE_BEHAVIOR: { NONE: 'none', LOOP: 'loop', PRISTINE_GREETING: 'pristine_greeting', EDIT_GENERATE: 'edit_generate', REGENERATE: 'regenerate' },
        SWIPE_DIRECTION: { LEFT: 'left', RIGHT: 'right' },
        SWIPE_SOURCE: { DELETE: 'delete', KEYBOARD: 'keyboard', BACK: 'back', AUTO_SWIPE: 'auto_swipe', SLASH_COMMAND: 'slash_command', SWIPE_PICKER: 'swipe_picker' },
        SWIPE_STATE: { NONE: 'none', SWIPING: 'swiping', EDITING: 'editing' },
    };
    const personaSettingKeys = ['personas', 'persona_descriptions', 'default_persona', 'persona_show_notifications', 'persona_auto_lock', 'persona_allow_multi_connections', 'persona_description', 'persona_description_position', 'persona_description_depth', 'persona_description_role', 'persona_description_lorebook'];
    let personaSettings: Record<string, unknown> | undefined;
    // Clone once per resource snapshot, not per read: callers must never receive
    // a writable detached copy that makes a rejected settings write look successful.
    const readonlyPersonaValue = (value: unknown): unknown => {
        if (value === null || typeof value !== 'object') return value;
        const target = Array.isArray(value) ? [] : {};
        for (const [key, entry] of Object.entries(value)) Object.defineProperty(target, key, { value: readonlyPersonaValue(entry), enumerable: true, configurable: true, writable: true });
        const reject = () => unsupported('power_user Persona settings write');
        return new Proxy(target, { set: reject, deleteProperty: reject, defineProperty: reject, setPrototypeOf: reject, preventExtensions: reject });
    };
    let catalog: { revision: string; selectedId: string; username: string; personas: { id: string; name: string }[]; powerUser?: Record<string, unknown>; avatarImage?: string; requiresReview?: boolean } | undefined;
    let personaSelecting = false, personaSelectionFailed = false;
    const updatePersonas = (value: typeof catalog) => {
        const previous = catalog?.selectedId;
        const nextSettings = host.sourcePersonas === true && value?.powerUser
            ? Object.fromEntries(personaSettingKeys.map(key => [key, readonlyPersonaValue(value.powerUser![key])]))
            : undefined;
        if (value?.avatarImage !== undefined) {
            if (typeof w.__extensionSetPersonaAvatar !== 'function') unsupported('source Persona avatar pixels');
            w.__extensionSetPersonaAvatar(value.selectedId, value.avatarImage);
        }
        catalog = value;
        personaSettings = nextSettings;
        host.publish?.('/script.js', 'name1', catalog!.username);
        host.publish?.('/scripts/personas.js', 'user_avatar', catalog!.selectedId);
        return previous;
    };
    const personaQueryContext = () => {
        if (!catalog || !personaSettings) return unsupported('Persona connection queries (source Persona settings are not loaded or authorized)');
        const context = host.getContext?.();
        if (!context) return unsupported('Persona connection queries (complete source context is not bound)');
        return context;
    };
    const findPersona = (names: Record<string, string>, selectedId: string, query: string, allowAvatar: boolean) => {
        const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const normalized = query && normalize(query);
        const matches = (name: string) => !query || (name ? normalize(name) === normalized : name === query);
        if (Object.hasOwn(names, selectedId) && (allowAvatar && selectedId === query || matches(names[selectedId]))) return selectedId;
        if (query && allowAvatar && Object.hasOwn(names, query)) return query;
        let first: string | undefined;
        for (const avatar of Object.keys(names)) {
            if (!matches(names[avatar])) continue;
            if (first !== undefined) {
                w.toastr.warning(popupT`Multiple personas found for given conditions.`);
                break;
            }
            first = avatar;
        }
        return first;
    };
    type Connection = { type: string; id: string };
    const renderConnections = (list: HTMLElement) => {
        const context = personaQueryContext();
        const descriptor = (personaSettings!.persona_descriptions as Record<string, any>)[catalog!.selectedId];
        const entities = [];
        for (const connection of descriptor?.connections ?? []) {
            if (connection.type === 'character') {
                const id = context.characters.findIndex((item: any) => item.avatar === connection.id);
                if (id !== -1) entities.push({ type: 'character', id, item: context.characters[id] });
            } else if (connection.type === 'group') {
                const item = context.groups.find((group: any) => group.id === connection.id);
                if (item) entities.push({ type: 'group', id: item.id, item });
            }
        }
        if (entities.length) host.buildAvatarList(w.jQuery(list), entities, { interactable: true });
        else list.textContent = popupT`[No character connections. Click one of the buttons above to connect this persona.]`;
    };
    let showingConnections = false;
    const checkConnection = (target: Connection, before: typeof catalog) => {
        if (!before || catalog !== before || personaLifecycleStopped || renderingPersonas || personaSelecting || personaSelectionFailed
            || !personas.isPersonaConnectionLocked(target)) throw Error('The Persona connection context changed. Inspect the current selection again.');
    };
    const unlinkConnections = async (target: Connection, before: NonNullable<typeof catalog>, personaId: string | null) => {
        checkConnection(target, before);
        await host.flushPersonaWrites();
        checkConnection(target, before);
        const release = host.holdPersonaSettings();
        let completed = false;
        try {
            const receipt = await host.request('personas.unlink', { expectedRevision: before.revision, personaId });
            checkConnection(target, before);
            if (receipt?.fresh !== true || !receipt.revision) throw Error('Unverified Persona unlink. Inspect the saved connections; do not replay it.');
            const saved = await host.request('personas.read', {});
            checkConnection(target, before);
            if (saved?.revision !== receipt.revision || saved.selectedId !== before.selectedId || !saved.powerUser) throw Error('Persona connections changed during publication.');
            updatePersonas(saved);
            personaPanel?.redraw();
            completed = true;
            if (personaSettings?.persona_show_notifications) {
                if (personaId === null) w.toastr.info(popupT`All connections to this character or group have been removed.`, popupT`Personas Unlocked`);
                else w.toastr.info(popupT`User persona ${(personaSettings.personas as Record<string, string>)[personaId] ?? personaId} is now unlocked from the current character ${host.getContext().name2}.`, popupT`Persona unlocked`);
            }
        } catch (error) {
            personaLifecycleStopped = personaSelectionFailed = true;
            throw error;
        } finally { release(completed); }
    };
    // The isolated realm has no upstream drawer. Mount only on an explicit rendering call.
    let personaPanel: ReturnType<typeof createPersonaPanel> | undefined, renderingPersonas = false;
    const pageSizes = [5, 10, 25, 50, 100, 250, 500, 1000];
    type PersonaView = { sort: string; perPage: number; grid: boolean; viewRevision: string };
    const verifiedView = (result: any): result is PersonaView & { fresh: true; revision?: string } => result?.fresh === true
        && typeof result.grid === 'boolean' && typeof result.viewRevision === 'string' && !!result.viewRevision
        && ['asc', 'desc'].includes(result.sort) && pageSizes.includes(result.perPage);
    const createPersonaPanel = () => {
        const doc: Document = w.document;
        const panel = doc.createElement('details');
        panel.id = 'persona-management-button';
        panel.innerHTML = '<summary>Personas</summary><div class="drawer-content">'
            + '<div class="persona-controls persona-locks"><strong></strong><button type="button" id="lock_persona_default">Default</button>'
            + '<button type="button" id="lock_user_name">Chat lock</button><button type="button" id="lock_persona_to_char"></button></div>'
            + '<div id="persona_connections_info_block" role="status"></div>'
            + '<div class="persona-controls"><button type="button" id="char_connections_button">Connected personas</button>'
            + '<div id="persona_connections_list" class="avatars_inline avatars_multiline text_muted" aria-label="Connected characters and groups"></div></div>'
            + '<div class="persona-controls"><input id="persona_search_bar" type="search" aria-label="Search personas" placeholder="Search personas">'
            + '<select id="persona_sort_order" aria-label="Sort personas"><option value="asc">Name A–Z</option><option value="desc">Name Z–A</option><option value="search" hidden>Relevance</option></select>'
            + '<button type="button" id="persona_grid_toggle" title="Toggle grid view" aria-label="Grid view" aria-controls="user_avatar_block">Grid</button></div>'
            + '<div id="persona_pagination_container" class="persona-controls"><button type="button" aria-label="Previous page">‹</button><output></output><button type="button" aria-label="Next page">›</button><select aria-label="Personas per page"></select></div>'
            + '<div id="user_avatar_block" no_desc_text="[No description]"></div></div>';
        const style = doc.createElement('style');
        style.textContent = '#persona-management-button{max-width:42rem;margin:.5rem 0}#persona-management-button summary{cursor:pointer;font-weight:600;padding:.4rem 0}'
            + '#persona-management-button .persona-controls{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem;margin-block:.5rem}#persona_search_bar{flex:1;min-width:8rem}'
            + '#persona_pagination_container select{margin-inline-start:auto}#user_avatar_block{max-height:48vh;overflow:auto}'
            + '#user_avatar_block .avatar-container{display:grid;grid-template-columns:3rem minmax(0,1fr);column-gap:.75rem;text-align:start;align-items:center;width:100%;padding:.6rem;color:inherit;font:inherit;cursor:pointer;background:transparent;border:0;border-inline-start:3px solid transparent;border-bottom:1px solid var(--SmartThemeBorderColor,#555)}'
            + '#user_avatar_block .avatar-container.selected{border-inline-start-color:currentColor;background:color-mix(in srgb,currentColor 9%,transparent)}'
            + '#persona_grid_toggle{font:inherit;cursor:pointer;min-width:2rem;padding:.25rem}#persona_grid_toggle[aria-pressed=true]{box-shadow:inset 0 -3px currentColor}'
            + '#user_avatar_block.gridView{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(6.25rem,100%),1fr));gap:.25rem}'
            + '#user_avatar_block.gridView .avatar-container{display:flex;flex-direction:column;text-align:center;gap:.25rem;min-width:0;padding:.5rem .25rem;overflow-wrap:anywhere}'
            + '#user_avatar_block.gridView .persona-heading{flex-direction:column;align-items:center}#user_avatar_block.gridView .persona-status{margin:0}'
            + '#user_avatar_block.gridView .ch_name,#user_avatar_block.gridView .ch_additional_info{font-size:.85em}#user_avatar_block.gridView .ch_description{display:none}'
            + '#user_avatar_block .avatar-container:not(.selected):hover{background:color-mix(in srgb,currentColor 5%,transparent)}'
            + '#user_avatar_block .persona-heading{display:flex;align-items:baseline;flex-wrap:wrap;gap:.25rem .75rem}#user_avatar_block .persona-status{margin-inline-start:auto;font-size:.82em}'
            + '#persona-management-button .persona-locks strong{margin-inline-end:auto;overflow-wrap:anywhere}#persona-management-button .persona-locks button{padding:.3rem .6rem;font:inherit;cursor:pointer}'
            + '#persona-management-button .persona-locks button.locked{font-weight:700;box-shadow:inset 0 -3px currentColor}#persona_connections_info_block:not(:empty){font-size:.9em;margin-block:.5rem;overflow-wrap:anywhere}'
            + '#persona_connections_list{flex:1 1 12rem;display:flex;gap:.35rem;flex-wrap:wrap;font-size:.85em;overflow-wrap:anywhere}#char_connections_button{font:inherit;padding:.3rem .6rem;cursor:pointer}'
            + '#user_avatar_block .avatar{grid-row:1/4}#user_avatar_block img{width:40px;height:40px;object-fit:cover;border-radius:50%}'
            + '#user_avatar_block .ch_description{white-space:pre-line;overflow-wrap:anywhere;max-height:4.5em;overflow:hidden;font-size:.9em}#user_avatar_block .text_muted,#user_avatar_block .ch_additional_info{opacity:.8}#user_avatar_block strong{overflow-wrap:anywhere}';
        panel.append(style);
        const drawer = panel.querySelector('.drawer-content')!, list = panel.querySelector<HTMLElement>('#user_avatar_block')!;
        const search = panel.querySelector('input')!, order = panel.querySelector('select')!, relevance = order.querySelector<HTMLOptionElement>('[value=search]')!;
        const bar = panel.querySelector('#persona_pagination_container')!, buttons = bar.querySelectorAll('button'), previous = buttons[0], next = buttons[1];
        const size = bar.querySelector('select')!, status = bar.querySelector('output')!;
        const gridButton = panel.querySelector<HTMLButtonElement>('#persona_grid_toggle')!;
        for (const n of pageSizes) {
            const option = doc.createElement('option'); option.value = String(n); option.textContent = n + ' per page'; size.append(option);
        }
        let ids: string[] = [], page = 1, view: PersonaView, version = 0, renderId = 0;
        const setView = ({ sort, perPage, grid, viewRevision }: PersonaView) => {
            view = { sort, perPage, grid, viewRevision };
            if (!search.value || order.value !== 'search') order.querySelector<HTMLOptionElement>('[value=' + sort + ']')!.selected = true;
            size.querySelector<HTMLOptionElement>('[value="' + perPage + '"]')!.selected = true;
            list.classList.toggle('gridView', grid);
            gridButton.setAttribute('aria-pressed', String(grid));
        };
        const available = () => panel.open && panel.isConnected && doc.getElementById(panel.id) === panel && !personaLifecycleStopped;
        const controls = panel.querySelector<HTMLElement>('.persona-locks')!, info = panel.querySelector<HTMLElement>('#persona_connections_info_block')!;
        const buttonsByType = {
            default: controls.querySelector<HTMLButtonElement>('#lock_persona_default')!,
            chat: controls.querySelector<HTMLButtonElement>('#lock_user_name')!,
            character: controls.querySelector<HTMLButtonElement>('#lock_persona_to_char')!,
        };
        let locking = false;
        const connections = panel.querySelector<HTMLElement>('#persona_connections_list')!;
        const chooser = panel.querySelector<HTMLButtonElement>('#char_connections_button')!;
        chooser.onclick = async () => {
            if (!available() || locking || chooser.disabled || !drawer.contains(chooser) || renderingPersonas || personaSelecting) return;
            locking = chooser.disabled = true;
            try { await personas.showCharConnections(available); }
            catch (error) {
                host.diagnostic?.(error);
                w.toastr.error(popupT`Could not confirm Persona connections. Inspect the saved state before trying again.`);
            } finally {
                locking = false;
                if (!personaLifecycleStopped) updateLocks();
            }
        };
        const updateLocks = () => {
            const context = host.getContext?.(), id = catalog!.selectedId;
            const names = personaSettings!.personas as Record<string, string>;
            controls.querySelector('strong')!.textContent = names[id] || catalog!.username;
            buttonsByType.character.textContent = context?.groupId ? popupT`Group lock` : popupT`Character lock`;
            for (const type of ['default', 'chat', 'character'] as const) {
                const button = buttonsByType[type];
                const bound = type === 'default' || (type === 'chat' ? context?.chatId && host.getChatSnapshot?.()?.bound : context?.groupId || context?.characters?.[context.characterId]?.avatar);
                const locked = !!id && !!bound && personas.isPersonaLocked(type);
                button.disabled = !bound || !id || locking || personaLifecycleStopped || personaSelectionFailed;
                button.classList.toggle('locked', locked);
                button.setAttribute('aria-pressed', String(locked));
            }
            const detail = temporaryPersonaInfo(id);
            info.textContent = detail ? popupT`Temporary persona in use.` : '';
            info.title = detail;
            chooser.disabled = locking || personaLifecycleStopped || personaSelectionFailed || !(context?.groupId || context?.characters?.[context.characterId]?.avatar);
        };
        for (const type of ['default', 'chat', 'character'] as const) {
            const button = buttonsByType[type];
            button.onclick = async () => {
                if (!available() || locking || renderingPersonas || personaSelecting || button.disabled || !controls.contains(button)) return;
                locking = true;
                controls.setAttribute('aria-busy', 'true');
                try {
                    updateLocks();
                    await personas.togglePersonaLock(type);
                } catch (error) {
                    host.diagnostic?.(error);
                    w.toastr.error(popupT`Could not confirm the persona lock. Check the saved state before trying again.`);
                } finally {
                    locking = false;
                    controls.removeAttribute('aria-busy');
                    if (!personaLifecycleStopped) updateLocks();
                }
            };
        }
        const loadImages = async () => {
            const stamp = ++version, revision = catalog!.revision;
            const images = list.querySelectorAll<HTMLImageElement>('img:not([src])');
            const active = () => version === stamp && available() && catalog?.revision === revision;
            for (let i = 0; i < images.length; i++) {
                const image = images[i];
                if (!active()) break;
                const id = image.parentElement!.dataset.avatarId;
                const data = await host.request('personas.image', { id, revision });
                if (!active()) break;
                if (typeof data !== 'string' || !data.startsWith('data:image/png;base64,')) throw Error('Invalid Persona list image.');
                image.src = data;
            }
        };
        const redraw = (target?: string) => {
            const { sort, perPage } = view;
            const names = personaSettings!.personas as Record<string, string>, descriptions = personaSettings!.persona_descriptions as Record<string, any>;
            let items = ids.map(id => ({ id, name: names[id] || id, description: String(descriptions[id]?.description || '') }));
            if (search.value) {
                const results = new w.Fuse(items, { keys: [{ name: 'name', weight: 20 }, { name: 'description', weight: 3 }], includeScore: true, ignoreLocation: true, useExtendedSearch: true, threshold: 0.2 }).search(search.value);
                items = results.map((row: any) => row.item);
                if (relevance.hidden) { relevance.hidden = false; relevance.selected = true; }
            } else { relevance.hidden = true; order.querySelector<HTMLOptionElement>('[value=' + sort + ']')!.selected = true; }
            if (order.value !== 'search') items.sort((a, b) => (sort === 'asc' ? 1 : -1) * String(a.name).localeCompare(String(b.name)));
            const at = target ? items.findIndex(item => item.id === target) : -1;
            const pages = Math.max(1, Math.ceil(items.length / perPage));
            page = at < 0 ? Math.min(pages, Math.max(page, 1)) : Math.floor(at / perPage) + 1;
            status.textContent = items.length ? page + ' / ' + pages : 'No personas found';
            previous.disabled = page === 1; next.disabled = page === pages;
            const rows = doc.createDocumentFragment();
            const stamp = ++renderId, context = host.getContext?.();
            updateLocks();
            try { renderConnections(connections); }
            catch (error) {
                connections.textContent = popupT`Connection previews unavailable.`;
                host.diagnostic?.(error);
            }
            for (const { id, name, description } of items.slice((page - 1) * perPage, page * perPage)) {
                const row = doc.createElement('button'); row.type = 'button'; row.className = 'avatar-container'; row.dataset.avatarId = id;
                row.innerHTML = '<span class="avatar"><img alt=""></span><span class="persona-heading"><strong class="ch_name"></strong><small class="persona-status"></small></span><span class="ch_additional_info"></span><span class="ch_description"></span>';
                const avatar = row.querySelector<HTMLElement>('.avatar')!; avatar.dataset.avatarId = avatar.title = id;
                const current = id === catalog!.selectedId;
                row.classList.toggle('selected', current); row.setAttribute('aria-pressed', String(current));
                const isDefault = id === personaSettings!.default_persona, chat = context?.chatMetadata?.persona === id;
                const connected = !!descriptions[id]?.connections?.some(personas.isPersonaConnectionLocked);
                row.classList.toggle('default_persona', isDefault);
                row.classList.toggle('locked_to_chat', chat);
                row.classList.toggle('locked_to_character', connected);
                row.querySelector('.persona-status')!.textContent = [current && popupT`Current`, isDefault && popupT`Default`, chat && popupT`Chat lock`,
                    connected && (context?.groupId ? popupT`Group lock` : popupT`Character lock`)].filter(Boolean).join(' · ');
                row.querySelector('.ch_name')!.textContent = name;
                row.querySelector('.ch_additional_info')!.textContent = descriptions[id]?.title || '';
                const body = row.querySelector('.ch_description')!, text = description || list.getAttribute('no_desc_text')!;
                body.textContent = text.split('\n').length < 3 ? text + '\n\xa0\n\xa0' : text;
                body.classList.toggle('text_muted', !description);
                row.onclick = () => {
                    if (!available() || locking || stamp !== renderId || row.parentNode !== list || renderingPersonas) return;
                    void personas.setUserAvatar(id).catch((error: unknown) => host.diagnostic?.(error));
                };
                rows.append(row);
            }
            list.replaceChildren(rows); list.scrollTop = 0;
            if (panel.open) void loadImages().catch((error: unknown) => host.diagnostic?.(error));
        };
        panel.ontoggle = () => {
            drawer.classList.toggle('openDrawer', panel.open);
            if (panel.open) void loadImages().catch((error: unknown) => host.diagnostic?.(error));
        };
        previous.onclick = () => { page--; redraw(); };
        next.onclick = () => { page++; redraw(); };
        const disableView = (disabled: boolean) => { size.disabled = order.disabled = gridButton.disabled = disabled; };
        const saveView = async (control: HTMLElement, change: { sort: string } | { perPage: number } | { grid: boolean }) => {
            if (!available() || !drawer.contains(control) || locking || renderingPersonas || personaSelecting || personaSelectionFailed || gridButton.disabled) return;
            const before = catalog!, previousView = view;
            disableView(true);
            renderingPersonas = true;
            try {
                const saved = await host.request('personas.view', { expectedRevision: before.revision, viewRevision: view.viewRevision, ...change });
                if (personaLifecycleStopped || !panel.isConnected) return;
                if (catalog !== before || view !== previousView) throw Error('Persona list changed while saving preferences.');
                if (!verifiedView(saved) || ('sort' in change ? saved.sort !== change.sort : 'perPage' in change ? saved.perPage !== change.perPage : saved.grid !== change.grid)) {
                    throw Error('Unverified Persona list preference. Reload the list before saving again.');
                }
                setView(saved);
                if ('perPage' in change) { page = 1; redraw(); }
                if ('sort' in change) redraw(before.selectedId);
                disableView(false);
            } catch (error) {
                if (personaLifecycleStopped || !panel.isConnected) return;
                setView(previousView);
                host.diagnostic?.(error);
                w.toastr.error(popupT`Could not confirm Persona display preferences. Reload the list before saving again.`);
            } finally { renderingPersonas = false; }
        };
        gridButton.onclick = () => saveView(gridButton, { grid: !view.grid });
        size.onchange = () => saveView(size, { perPage: Number(size.value) });
        order.oninput = () => {
            if (order.value === 'search') return redraw(catalog!.selectedId);
            return saveView(order, { sort: order.value });
        };
        search.oninput = () => { page = 1; redraw(); };
        return {
            redraw,
            render(avatars: string[], target: string, preferences: PersonaView) {
                setView(preferences);
                disableView(false);
                ids = avatars.slice();
                redraw(target);
                if (!panel.isConnected) doc.body.prepend(panel);
            },
            applyChange(id: string, removed: boolean) {
                const index = ids.indexOf(id);
                if (removed) {
                    if (index !== -1) ids.splice(index, 1);
                } else if (index === -1) {
                    ids.push(id);
                    ids.sort(Intl.Collator().compare);
                }
                redraw(removed ? undefined : id);
            },
        };
    };

    const personas = {
        isPersonaPanelOpen() { return w.document?.querySelector('#persona-management-button .drawer-content')?.classList.contains('openDrawer') ?? false; },
        persona_description_positions,
        get user_avatar() { if (!catalog) return unsupported('user_avatar (Persona catalog is not loaded)'); return catalog.selectedId; },
        getUserAvatar: (avatarImg: string) => `User Avatars/${avatarImg}`,
        getCurrentConnectionObj() {
            const context = personaQueryContext();
            if (context.groupId) return { type: 'group', id: context.groupId };
            const avatar = context.characters[Number(context.characterId)]?.avatar;
            return avatar ? { type: 'character', id: avatar } : null;
        },
        getConnectedPersonas(characterKey?: string | null) {
            const context = personaQueryContext();
            characterKey ??= context.groupId || context.characters[Number(context.characterId)]?.avatar;
            return Object.entries(personaSettings!.persona_descriptions as Record<string, any>)
                .filter(([, { connections }]) => connections?.some((connection: any) => connection.id === characterKey))
                .map(([key]) => key);
        },
        isPersonaConnectionLocked(connection: { type: string; id: string }) {
            const context = personaQueryContext(), group = context.groupId ?? null;
            return (!group && connection.type === 'character' && connection.id === context.characters[context.characterId]?.avatar)
                || (group && connection.type === 'group' && connection.id === group);
        },
        async setPersonaLockState(state: boolean, type = 'chat') {
            if (typeof state !== 'boolean') throw new TypeError('Expected a boolean Persona lock state.');
            await changePersonaLock(type, state ? 'on' : 'off');
        },
        async togglePersonaLock(type = 'chat'): Promise<boolean> {
            return changePersonaLock(type, 'toggle');
        },
        isPersonaLocked(type = 'chat') {
            const context = personaQueryContext();
            switch (type) {
                case 'default': return personaSettings!.default_persona === catalog!.selectedId;
                case 'chat': return context.chatMetadata.persona == catalog!.selectedId;
                case 'character': return !!(personaSettings!.persona_descriptions as Record<string, any>)[catalog!.selectedId]?.connections?.some(personas.isPersonaConnectionLocked);
                default: throw new Error(`Unknown persona lock type: ${type}`);
            }
        },
        async getUserAvatars(doRender = true, openPageAt = '') {
            if (doRender && (!catalog?.revision || !personaSettings || !w.document?.body || personaSelecting || personaSelectionFailed || renderingPersonas || personaLifecycleStopped)) {
                return unsupported('getUserAvatars rendering requires an idle approved browser Persona catalog.');
            }
            const before = catalog;
            if (doRender) renderingPersonas = true;
            try {
                const result = doRender ? await host.request('personas.render', { expectedRevision: before!.revision }) : undefined;
                const avatars = doRender ? result?.avatars : await host.request('personas.avatars', {});
                if (!Array.isArray(avatars) || avatars.length > 512 || avatars.some(id => typeof id !== 'string' || !id || id.length > 512 || /[\\/\x00-\x1f\x7f]/.test(id)) || new Set(avatars).size !== avatars.length) throw Error('Invalid Persona avatar filename inventory.');
                if (doRender) {
                    if (!verifiedView(result) || !result.revision) throw Error('Unverified Persona render receipt. Do not replay it.');
                    const saved = result.revision === before!.revision ? before : await host.request('personas.read', {});
                    if (personaLifecycleStopped || catalog !== before || saved?.revision !== result.revision || !saved || saved.selectedId !== before!.selectedId || !saved.powerUser
                        || avatars.some(id => !Object.hasOwn(saved.powerUser.personas, id))) throw Error('Persona list changed during rendering. Reload before continuing.');
                    if (saved !== before) updatePersonas(saved);
                    personaPanel ??= createPersonaPanel();
                    personaPanel.render(avatars, openPageAt, result);
                }
                return avatars;
            } finally { if (doRender) renderingPersonas = false; }
        },
        updatePersonaConnectionsAvatarList() {
            const list = w.document?.getElementById('persona_connections_list');
            if (list) renderConnections(list);
        },
        async showCharConnections(available: () => boolean = () => true): Promise<void> {
            const target = personas.getCurrentConnectionObj();
            if (!target || showingConnections) throw Error('Select a character or group and close the previous Persona chooser first.');
            showingConnections = true;
            try {
                while (available()) {
                    const before = catalog!;
                    checkConnection(target, before);
                    const descriptions = personaSettings!.persona_descriptions as Record<string, any>;
                    const ids = personas.getConnectedPersonas(target.id).filter(id => descriptions[id].connections.some(personas.isPersonaConnectionLocked));
                    const inventory = ids.length ? new Set(await personas.getUserAvatars(false)) : new Set<string>();
                    checkConnection(target, before);
                    if (!available()) return;
                    const images = new Map<string, string | null>();
                    let bytes = 0;
                    for (const id of ids) {
                        if (!inventory.has(id) || !Object.hasOwn(personaSettings!.personas as object, id)) { images.set(id, null); continue; }
                        const image = await host.request('personas.image', { id, revision: before.revision });
                        checkConnection(target, before);
                        if (!available()) return;
                        if (typeof image !== 'string' || !image.startsWith('data:image/png;base64,')) throw Error('Invalid connected Persona image.');
                        bytes += image.length;
                        if (bytes > 24 * 1024 * 1024) throw Error('Connected Persona images exceed 24 MiB.');
                        images.set(id, image);
                    }
                    for (const [id, image] of images) w.__extensionSetPersonaAvatar(id, image);
                    let unlink: string | null | undefined;
                    const chosen = await personas.askForPersonaSelection(popupT`Persona Connections`,
                        popupT`The following personas are connected to the current character.\n\nClick on a persona to select it for the current character.\nShift + Click to unlink the persona from the character.`, ids, {
                            okButton: popupT`Ok`, highlightPersonas: true,
                            targetedChar: { ...target, remove() { unlink = null; } },
                            shiftClickHandler(element: HTMLElement) { unlink = element.dataset.pid; },
                        });
                    if (!available()) return;
                    checkConnection(target, before);
                    if (unlink === null || unlink !== undefined && chosen === unlink) {
                        await unlinkConnections(target, before, unlink);
                        if (unlink === null) return;
                        continue;
                    }
                    if (chosen) {
                        await personas.setUserAvatar(chosen, { toastPersonaNameChange: false });
                        if (personaSettings?.persona_show_notifications) w.toastr.success(popupT`Selected persona ${(personaSettings.personas as Record<string, string>)[chosen]} for current chat.`, popupT`Connected Persona Selected`);
                    }
                    return;
                }
            } finally { showingConnections = false; }
        },
        buildPersonaAvatarList(block: any, ids: string[], { empty = true, interactable = false, highlightFavs = true }: any = {}) {
            if (!catalog || !personaSettings || typeof host.buildAvatarList !== 'function') return unsupported('buildPersonaAvatarList (approved browser Persona catalog is not bound)');
            const names = personaSettings.personas as Record<string, unknown>, descriptions = personaSettings.persona_descriptions as Record<string, any>;
            const entities = ids.map(id => ({ type: 'persona', id, item: { name: names[id], description: descriptions[id]?.description || '', avatar: id, fav: personaSettings!.default_persona === id } }));
            host.buildAvatarList(w.jQuery(block), entities, { empty, interactable, highlightFavs });
        },
        async askForPersonaSelection(title: string, text: string, ids: string[], { okButton = 'None', shiftClickHandler, highlightPersonas = false, targetedChar }: any = {}) {
            if (!catalog || !personaSettings || typeof host.popup?.Popup !== 'function') return unsupported('askForPersonaSelection (approved browser Persona catalog and Popup are required)');
            const content = w.document.createElement('div'), heading = w.document.createElement('h3'), description = w.document.createElement('div'), list = w.document.createElement('div');
            heading.textContent = title; description.textContent = text;
            description.className = 'multiline m-b-1'; list.className = 'persona-list avatars_inline avatars_multiline text_muted';
            content.append(heading, description, list);
            if (ids.length) personas.buildPersonaAvatarList(list, ids, { interactable: true });
            else list.textContent = popupT`[Currently no personas connected]`;
            const highlighted = Array.isArray(highlightPersonas) ? highlightPersonas : highlightPersonas
                ? host.getChatSnapshot().chat.filter((row: any) => typeof row.force_avatar === 'string' && row.force_avatar.startsWith('User Avatars/')).map((row: any) => row.force_avatar.slice('User Avatars/'.length)) : [];
            for (const block of list.querySelectorAll('.avatar[data-type="persona"]')) {
                const id = block.dataset.pid;
                block.dataset.result = String(100 + ids.indexOf(id));
                if (shiftClickHandler) block.addEventListener('click', function (this: HTMLElement, event: MouseEvent) { if (event.shiftKey) shiftClickHandler(this, event); });
                if (highlighted.includes(id)) { block.classList.add('is_active'); block.title += '\n\n' + popupT`Was used in current chat.`; if (block.classList.contains('is_fav')) block.title += '\n' + popupT`Is your default persona.`; }
            }
            const before = catalog;
            const manualTarget = targetedChar && typeof targetedChar.remove !== 'function' ? { type: targetedChar.type, id: targetedChar.id } : null;
            if (manualTarget) checkConnection(manualTarget, before);
            const customButtons = targetedChar ? [{ text: popupT`Remove All Connections`, result: 2 }] : [];
            const result = await new host.popup.Popup(content, host.popup.POPUP_TYPE.TEXT, '', { okButton, customButtons }).show();
            if (Number(result) === 2 && targetedChar) {
                if (manualTarget) await unlinkConnections(manualTarget, before, null);
                else targetedChar.remove();
            }
            return Number(result) >= 100 ? ids[Number(result) - 100] ?? null : null;
        },
        async autoSelectPersona(name: string, { personaKey = null }: { personaKey?: string | null } = {}): Promise<boolean> {
            if (!catalog || !personaSettings) return unsupported('autoSelectPersona (source Persona settings are not loaded or authorized)');
            const selected = findPersona(personaSettings.personas as Record<string, string>, catalog.selectedId, personaKey ?? name, !!personaKey);
            if (!selected) return false;
            await personas.setUserAvatar(selected);
            return true;
        },
        async setUserAvatar(this: any, avatar: unknown, options: any = {}, active?: () => void) {
            if (!catalog) unsupported('setUserAvatar (load the Persona catalog first)');
            const id = avatar && typeof avatar === 'string' ? avatar : w.jQuery(this).attr('data-avatar-id');
            if (typeof id !== 'string' || !catalog!.personas.some(row => row.id === id)) throw Error('Persona not found in the inspected catalog.');
            if (personaSelecting || personaSelectionFailed) throw Error('Persona selection is unavailable. Reload the extension before continuing.');
            if (catalog!.selectedId === id) return;
            if (options.navigateToCurrent && !host.sourcePersonas) unsupported('setUserAvatar.navigateToCurrent (upstream Persona DOM)');
            const previousName = catalog!.username, previousChatLock = host.getContext?.()?.chatMetadata?.persona;
            personaSelecting = true;
            try {
                await host.flushPersonaWrites();
                active?.();
                await runPersonaDecision(undefined, { id, expectedRevision: catalog!.revision }, active);
                active?.();
                personaPanel?.redraw(options.navigateToCurrent ? id : undefined);
                const names = personaSettings?.personas as Record<string, unknown> | undefined, name = names?.[id];
                if (name && personaSettings?.persona_show_notifications) {
                    const metadata = host.getContext?.()?.chatMetadata ?? {};
                    // Report an auto-lock only when the acknowledged chat metadata
                    // confirms it. No-chat selection cannot persist a chat lock.
                    const autoLocked = personaSettings.persona_auto_lock && previousChatLock !== id && metadata.persona === id;
                    if (options.toastPersonaNameChange !== false) {
                        if (autoLocked) w.toastr.success(popupT`Persona ${name} selected and auto-locked to current chat`, popupT`Persona Selected`);
                        else if (name !== previousName && !personas.isPersonaPanelOpen()) w.toastr.success(popupT`Your messages will now be sent as ${catalog!.username}`, popupT`Persona Changed`);
                    }
                    notifyTemporaryPersona(id);
                }
            } catch (cause) { personaSelectionFailed = true; throw cause; } finally { personaSelecting = false; }
            active?.();
            await host.eventSource?.emit(host.events.PERSONA_CHANGED, catalog!.selectedId);
        },
    };
    // Initialization is private to the frame loader, not a virtual module export.
    const redrawPersonaImages = () => {
        const images = w.document?.querySelectorAll('.mes[is_user="true"][force_avatar="false"] .avatar img');
        if (images?.length) {
            if (typeof w.__extensionThumbnailUrl !== 'function') unsupported('source Persona message avatar pixels');
            const source = w.__extensionThumbnailUrl('persona', catalog!.selectedId);
            for (let index = 0; index < images.length; index++) images[index].setAttribute('src', source);
        }
    };
    Object.defineProperty(personas, 'applyPersonaCatalog', { value: async (action: string, id: string, previous: string, revision: string, active: () => void, chatRevision?: string) => {
        const verify = () => {
            active();
            if (inspectPersonaLock('default') !== previous) throw Error('The displayed Persona catalog changed during publication.');
        };
        verify();
        const saved = await host.request('personas.read', {});
        verify();
        const removed = action === 'delete';
        if (saved.revision !== revision || !saved.powerUser || saved.selectedId !== catalog!.selectedId
            || Object.hasOwn(saved.powerUser.personas, id) === removed) throw Error('The saved Persona catalog did not match the command.');
        if (action === 'register' && (id !== saved.selectedId || saved.username !== catalog!.username)) throw Error('Unexpected Persona registration.');
        const image = removed ? null : await host.request('personas.image', { id, revision });
        verify();
        w.__extensionSetPersonaAvatar(id, image);
        updatePersonas(saved);
        if (action === 'register') notifyPersonaRegistration();
        if (chatRevision) {
            const metadata = host.getChatSnapshot().chatMetadata;
            if (metadata.persona === id) {
                const next = { ...metadata };
                delete next.persona;
                host.updateChatMetadata(next);
            }
            w.document?.getElementById('chat')?.setAttribute('data-revision', chatRevision);
        }
        if (id === saved.selectedId) {
            const label = w.document?.getElementById('your_name');
            if (label) label.textContent = saved.username;
            redrawPersonaImages();
        }
        personaPanel?.applyChange(id, removed);
    } });
    Object.defineProperty(personas, 'applyPersonaName', { value: async (username: string, revision: string, active: () => void) => {
        const inspected = inspectPersonaLock('default');
        const saved = await host.request('personas.read', {});
        active();
        if (inspectPersonaLock('default') !== inspected || saved.revision !== revision || saved.username !== username || saved.selectedId !== catalog!.selectedId || !saved.powerUser) throw Error('Persona name changed during publication.');
        updatePersonas(saved);
        const label = w.document?.getElementById('your_name');
        if (label) label.textContent = username;
        if (personaSettings?.persona_show_notifications && !personas.isPersonaPanelOpen()) w.toastr.success(popupT`Your messages will now be sent as ${username}`, popupT`Persona Changed`);
    } });
    const inspectPersonaLock = (type: string) => {
        if (type !== 'chat' && type !== 'character' && type !== 'default') throw Error('Unknown Persona lock type.');
        if (!host.sourcePersonas || !catalog?.revision || !personaSettings || personaSelecting || personaSelectionFailed) throw Error('Persona lock requires an idle approved Persona catalog.');
        if (type === 'chat' && (!host.getChatSnapshot().bound || !host.getContext().chatId)) throw Error('Persona chat lock requires a selected conversation.');
        return catalog.revision;
    };
    const changePersonaLock = (type: string, state: 'on' | 'off' | 'toggle'): Promise<boolean> => {
        inspectPersonaLock(type);
        return host.executePersonaLock(type, state);
    };
    Object.defineProperty(personas, 'inspectPersonaLock', { value: inspectPersonaLock });
    Object.defineProperty(personas, 'applyPersonaLock', { value: async (type: string, requested: boolean, revision: string, active: () => void, chatRevision?: string) => {
        const inspected = inspectPersonaLock(type);
        const previous = personaSettings!.persona_descriptions as Record<string, any>;
        const wasUnlockable = requested || (type === 'chat' ? host.getChatSnapshot().chatMetadata.persona : previous[catalog!.selectedId]?.connections);
        if (revision !== inspected) {
            const saved = await host.request('personas.read', {});
            active();
            if (inspectPersonaLock(type) !== inspected || saved.revision !== revision || saved.selectedId !== catalog!.selectedId || !saved.powerUser) throw Error('Persona lock catalog changed during publication.');
            updatePersonas(saved);
        }
        if (type === 'chat') {
            const metadata = { ...host.getChatSnapshot().chatMetadata };
            if (requested) metadata.persona = catalog!.selectedId;
            else if (metadata.persona) delete metadata.persona;
            host.updateChatMetadata(metadata);
            w.document?.getElementById('chat')?.setAttribute('data-revision', chatRevision);
        }
        if (type !== 'default' && personas.isPersonaLocked(type) !== requested) throw Error('Saved Persona lock does not match the selected context.');
        personaPanel?.redraw();
        if (type === 'default' && !Object.hasOwn(personaSettings!.personas as object, catalog!.selectedId)) {
            w.toastr.warning(popupT`You must bind a name to this persona before you can set it as the default.`, popupT`Persona Name Not Set`);
        }
        if (type === 'default' || !personaSettings?.persona_show_notifications || !wasUnlockable) return;
        const name = catalog!.username, target = host.getContext().name2;
        if (type === 'character' && requested) {
            const unlinked: string[] = [];
            if (revision !== inspected && !personaSettings.persona_allow_multi_connections) {
                const current = personaSettings.persona_descriptions as Record<string, any>;
                const names = personaSettings.personas as Record<string, string>;
                for (const [id, descriptor] of Object.entries(previous)) {
                    if (id !== catalog!.selectedId && descriptor.connections?.some(personas.isPersonaConnectionLocked)
                        && !current[id]?.connections?.some(personas.isPersonaConnectionLocked)) unlinked.push(host.utils.escapeHtml(names[id] ?? ''));
                }
            }
            if (!unlinked.length && personas.isPersonaPanelOpen()) return;
            const additional = unlinked.length ? '<br /><br />' + popupT`Unlinked existing persona${unlinked.length > 1 ? 's' : ''}: ${unlinked.join(', ')}` : '';
            w.toastr.success(popupT`User persona ${host.utils.escapeHtml(name)} is locked to character ${host.utils.escapeHtml(target)}${additional}`, popupT`Persona Locked`, { escapeHtml: false });
        } else if (!personas.isPersonaPanelOpen()) {
            if (requested) notifyPersonaChatLock(name, target);
            else w.toastr.info(type === 'chat' ? popupT`Persona ${name} is now unlocked from this chat.` : popupT`Persona ${name} is now unlocked from character ${target}.`, popupT`Persona Unlocked`);
        }
    } });
    Object.defineProperty(personas, 'initialize', { value: async () => { updatePersonas(await host.request('personas.read', {})); } });
    // Internal identity accessor, not an invented upstream personas.js export.
    Object.defineProperty(personas, 'getUserName', { value: () => {
        if (!catalog) return unsupported('name1 (Persona catalog is not loaded)');
        return catalog.username;
    } });
    let personaLoadedChat: string | undefined, personaLifecycleStopped = false;
    const notifyPersonaRegistration = () => {
        if (personaSettings?.persona_show_notifications) {
            w.toastr.info(popupT`Creating a new persona for currently selected user name and avatar...`, popupT`Persona Not Found`);
        }
    };
    const notifyPersonaChatLock = (name: string, target: string) => {
        w.toastr.success(popupT`User persona ${name} is locked to ${target} in this chat`, popupT`Persona Locked`);
    };
    const temporaryPersonaInfo = (id: string) => {
        const names = personaSettings!.personas as Record<string, unknown>, name = names[id];
        const metadata = host.getContext?.()?.chatMetadata ?? {};
        const chatLock = metadata.persona, defaultLock = personaSettings!.default_persona;
        const differentChat = !!chatLock && chatLock !== id, differentDefault = !!defaultLock && defaultLock !== id;
        if (!differentChat && (chatLock || !differentDefault)) return '';
        return popupT`A different persona is locked to this chat, or you have a different default persona set. The currently selected persona will only be temporary, and resets on reload. Consider locking this persona to the chat if you want to permanently use it.`
            + '\n\n' + popupT`Current Persona: ${name}`
            + (differentChat ? '\n' + popupT`Chat persona: ${names[chatLock]}` : '')
            + (differentDefault ? '\n' + popupT`Default persona: ${names[String(defaultLock)]}` : '');
    };
    const notifyTemporaryPersona = (id: string) => {
        if (!personaSettings?.persona_show_notifications || !(personaSettings.personas as Record<string, unknown>)[id] || personas.isPersonaPanelOpen()) return;
        const info = temporaryPersonaInfo(id);
        if (info) {
            w.toastr.info(popupT`This persona is only temporarily chosen. Click for more info.`, popupT`Temporary Persona`, {
                preventDuplicates: true,
                onclick: () => w.toastr.info(host.utils.escapeHtml(info).replaceAll('\n', '<br />'), popupT`Temporary Persona`, { escapeHtml: false }),
            });
        }
    };
    const acceptPersonaContext = (value: any, redraw = true) => {
        const previous = catalog?.selectedId;
        if (value?.catalog) updatePersonas(value.catalog);
        if (value?.chatMetadata) host.updateChatMetadata(value.chatMetadata);
        if (redraw && !personaSelecting && (value?.catalog || value?.chatMetadata)) {
            personaPanel?.redraw(previous !== catalog?.selectedId ? catalog?.selectedId : undefined);
        }
        for (const [id, image] of Object.entries(value?.avatarImages ?? {})) {
            if ((image !== null && typeof image !== 'string') || typeof w.__extensionSetPersonaAvatar !== 'function') throw Error('Invalid native Persona candidate image.');
            w.__extensionSetPersonaAvatar(id, image);
        }
    };
    const runPersonaDecision = async (bindingId: string | undefined, decision: Record<string, unknown>, active?: () => void) => {
        const automatic = bindingId !== undefined, operation = automatic ? 'personas.auto' : 'personas.select';
        // The source notice describes the pre-switch lock, not whether a metadata write was needed.
        const willAutoLock = automatic && personaSettings?.persona_auto_lock && catalog!.selectedId !== host.getContext().chatMetadata.persona;
        const releaseSettings = host.holdPersonaSettings();
        let completed = false, invocationId: string | undefined;
        try {
            active?.();
            let value = await host.request(`${operation}.start`, { ...(automatic ? { bindingId } : {}), ...decision });
            invocationId = value.invocationId;
            while (value.state === 'pending') {
                active?.();
                if (personaLifecycleStopped) throw Error('Automatic Persona lifecycle stopped. Inspect native state; do not replay it.');
                const callback = value.callback;
                if (callback) {
                    let error: string | undefined, result: unknown;
                    try {
                        acceptPersonaContext(callback.context);
                        await host.refreshPersonaMacros();
                        if (automatic && callback.event === host.events.PERSONA_CREATED) notifyPersonaRegistration();
                        if (callback.event === host.events.MESSAGE_RECEIVED || callback.event === host.events.CHARACTER_MESSAGE_RENDERED) {
                            await host.stagePersonaGreeting(callback.event, callback.args[0], callback.context.greeting);
                        } else await host.eventSource.emit(callback.event, ...callback.args);
                        await host.flushPersonaMacros();
                        if (callback.event === host.events.CHARACTER_FIRST_MESSAGE_SELECTED) result = { input: callback.args[0].input, output: callback.args[0].output,
                            character: callback.args[0].character };
                        else if (callback.event === host.events.CHARACTER_EDITED) result = { character: callback.args[0].detail.character };
                    } catch (cause) { error = String(cause).slice(0, 4096); }
                    active?.();
                    await host.request(`${operation}.ack`, { invocationId, callbackId: callback.callbackId, ...(error === undefined ? result === undefined ? {} : { result } : { error }) });
                } else await new Promise(resolve => w.setTimeout(resolve, 15));
                active?.();
                value = await host.request(`${operation}.poll`, { invocationId });
            }
            active?.();
            if (value.state !== 'done' || value.error) throw Error(value.error?.message ?? 'Invalid native automatic Persona lifecycle receipt.');
            const saved = value.result;
            if (saved.requiresReview) throw Error('Automatic Persona selection was saved, but its transcript requires new browser approval. Destroy this realm and inspect it again; do not retry selection.');
            acceptPersonaContext(saved, false);
            if (saved.chat) await host.publishPersonaTranscript(saved.chat, saved.groupReload !== undefined,
                saved.greeting?.refreshed ? 'character' : saved.groupReload?.created ? 'group' : undefined);
            // A terminal receipt carries the new chat lock in chat.metadata, not chatMetadata.
            if (automatic) personaPanel?.redraw(saved.identityChanged ? catalog!.selectedId : undefined);
            if (saved.identityChanged) {
                redrawPersonaImages();
                const zoomed = w.document?.querySelectorAll('.zoomed_avatar[forchar]');
                for (let index = 0; index < (zoomed?.length ?? 0); index++) zoomed[index].remove();
                if (automatic) notifyTemporaryPersona(catalog!.selectedId);
            }
            if (saved.groupReload) {
                await host.eventSource.emit(host.events.CHAT_CHANGED, host.getContext().chatId);
                if (saved.groupReload.created) await host.eventSource.emit(host.events.GROUP_CHAT_CREATED);
            }
            if (automatic && saved.identityChanged) {
                await host.eventSource.emit(host.events.PERSONA_CHANGED, catalog!.selectedId);
                if (personaSettings?.persona_show_notifications && saved.reason !== 'repair') {
                    const name = (personaSettings.personas as Record<string, unknown>)[catalog!.selectedId];
                    let message = popupT`Auto-selected persona based on ${saved.reason} connection.<br />Your messages will now be sent as ${host.utils.escapeHtml(String(name))}.`;
                    if (willAutoLock) message += '<br /><br />' + popupT`Auto-locked this persona to current chat.`;
                    w.toastr.success(message, popupT`Persona Auto Selected`, { escapeHtml: false });
                }
            } else if (automatic && saved.autoLocked && personaSettings?.persona_show_notifications && !personas.isPersonaPanelOpen()) {
                notifyPersonaChatLock(catalog!.username, host.getContext().name2);
            }
            completed = true;
            return saved;
        } catch (error) {
            personaLifecycleStopped = true;
            // Cancellation is observation-only after a commit, never a replay.
            if (invocationId !== undefined) try { await host.request(`${operation}.cancel`, { invocationId }); } catch { /* The owning realm may already be fenced. */ }
            throw error;
        } finally { releaseSettings(completed); }
    };
    const loadPersonaForCurrentChat = async () => {
        if (host.personaAutoEnabled !== true || personaLifecycleStopped) return;
        const context = host.getContext?.();
        if (!context?.chatId || !host.getChatSnapshot?.().bound) return;
        const key = JSON.stringify([context.groupId ?? null, context.characterId ?? null, context.chatId]);
        // Set before the first await; nested group CHAT_CHANGED must not await
        // its own in-flight reload or reopen an already-consumed chooser.
        if (key === personaLoadedChat) return;
        personaLoadedChat = key;
        try {
            await host.flushPersonaWrites();
            let inspected = await host.request('personas.auto.inspect', {});
            acceptPersonaContext(inspected);
            if (inspected.inspection.phase === 'repair') {
                await runPersonaDecision(inspected.bindingId, {});
                inspected = await host.request('personas.auto.inspect', {});
                acceptPersonaContext(inspected);
            }
            const decision: Record<string, unknown> = {};
            if (inspected.inspection.choiceIds.length) {
                decision.choiceId = await personas.askForPersonaSelection(popupT`Select Persona`, popupT`Multiple personas are connected to this character.\nSelect a persona to use for this chat.`, inspected.inspection.choiceIds,
                    { highlightPersonas: true, targetedChar: inspected.inspection.target ? { ...inspected.inspection.target, remove() { decision.removeConnections = true; } } : undefined });
            }
            const saved = await runPersonaDecision(inspected.bindingId, decision);
            if (decision.removeConnections && personaSettings?.persona_show_notifications) w.toastr.info(popupT`All connections to this character or group have been removed.`, popupT`Personas Unlocked`);
            return saved;
        } catch (error) { personaLifecycleStopped = true; throw error; }
    };
    Object.defineProperty(personas, 'startAutomaticLifecycle', { value: () => {
        w.addEventListener('pagehide', () => { personaLifecycleStopped = true; }, { once: true });
        w.addEventListener('freeze', () => { personaLifecycleStopped = true; }, { once: true });
        if (host.personaAutoEnabled !== true) return;
        host.eventSource.on(host.events.CHAT_CHANGED, loadPersonaForCurrentChat);
        return loadPersonaForCurrentChat();
    } });
    const DEFAULT_REASONING_TEMPLATE = 'Think XML';
    const ReasoningType = { Model: 'model', Parsed: 'parsed', Manual: 'manual', Edited: 'edited' };
    const ReasoningState = { None: 'none', Thinking: 'thinking', Done: 'done', Hidden: 'hidden' };
    let reasoningSettings: { mainApi: string; source: string; showThoughts: boolean; textGenType: string; templates?: readonly string[]; reasoning?: Readonly<{ name: string; auto_parse: boolean; auto_expand: boolean; show_hidden: boolean; prefix: string; suffix: string; separator: string }>; trimSpaces?: boolean; streamFadeIn?: boolean } | undefined;
    const readReasoningSetting = (name: 'reasoning' | 'trimSpaces') => {
        if (!reasoningSettings || reasoningSettings[name] === undefined) return unsupported(`power_user.${name === 'trimSpaces' ? 'trim_spaces' : name} (reasoning settings are not loaded)`);
        return reasoningSettings[name];
    };
    type ReasoningMessage = { mes: string; gen_started: string; extra?: { reasoning?: string; reasoning_display_text?: string | null; reasoning_duration?: number | null; reasoning_type?: string } };
    type ReasoningPrefix = { prefixReasoning: string; prefixIncomplete: boolean; prefixDuration: number | null; prefixReasoningFormatted: string };
    const reasoningChat = (): ReasoningMessage[] => {
        if (typeof host.getChatSnapshot !== 'function') return unsupported('ReasoningHandler (chat snapshot is not bound)');
        return host.getChatSnapshot().chat;
    };
    const trimReasoningSpaces = (value: string) => !value || typeof value !== 'string' ? value : readReasoningSetting('trimSpaces') ? value.trim() : value;
    const setReasoningDataset = (element: HTMLElement, name: string, value: string | null | undefined) => {
        if (value === null) delete element.dataset[name];
        else element.dataset[name] = String(value);
    };
    const handlerState = new WeakMap<ReasoningHandler, { hidden: boolean; parsing: boolean; messageStart: number | null }>();
    // Keep private state in this factory: downlevel private-field helpers would
    // otherwise escape the function serialized into the browser frame.
    class ReasoningHandler {
        state = ReasoningState.None;
        type: string | null | undefined = null;
        reasoning = '';
        reasoningDisplayText: string | null = null;
        startTime: Date | null = null;
        endTime: Date | null = null;
        initialTime: Date;
        messageDom: HTMLElement | null = null;
        messageReasoningDetailsDom: HTMLDetailsElement | null = null;
        messageReasoningContentDom: HTMLElement | null = null;
        messageReasoningHeaderDom: HTMLElement | null = null;
        constructor(timeStarted: Date | null = null) {
            this.initialTime = timeStarted ?? new Date();
            handlerState.set(this, { hidden: reasoning.isHiddenReasoningModel(), parsing: false, messageStart: null });
        }
        initContinue(promptReasoning: ReasoningPrefix) {
            this.reasoning = promptReasoning.prefixReasoning;
            this.state = promptReasoning.prefixIncomplete ? ReasoningState.None : ReasoningState.Done;
            this.startTime = this.initialTime;
            this.endTime = promptReasoning.prefixDuration ? new Date(this.initialTime.getTime() + promptReasoning.prefixDuration) : null;
        }
        initHandleMessage(messageIdOrElement: number | HTMLElement | ArrayLike<HTMLElement>, { reset = false } = {}) {
            const element: HTMLElement = typeof messageIdOrElement === 'number'
                ? w.document.querySelector(`#chat [mesid="${messageIdOrElement}"]`)
                : messageIdOrElement instanceof w.HTMLElement ? messageIdOrElement as HTMLElement : w.$(messageIdOrElement)[0];
            const messageId = Number(element.getAttribute('mesid'));
            const chat = reasoningChat();
            if (isNaN(messageId) || !chat[messageId]) return;
            if (!chat[messageId].extra) chat[messageId].extra = {};
            const extra = chat[messageId].extra!;
            if (extra.reasoning) this.state = ReasoningState.Done;
            else if (extra.reasoning_duration) this.state = ReasoningState.Hidden;
            this.type = extra.reasoning_type;
            this.reasoning = extra.reasoning ?? '';
            this.reasoningDisplayText = extra.reasoning_display_text ?? null;
            if (this.state !== ReasoningState.None) {
                this.initialTime = new Date(chat[messageId].gen_started);
                this.startTime = this.initialTime;
                this.endTime = new Date(this.startTime.getTime() + (extra.reasoning_duration ?? 0));
            }
            this.messageDom = element;
            if (reset) {
                this.state = handlerState.get(this)!.hidden ? ReasoningState.Thinking : ReasoningState.None;
                this.type = null;
                this.reasoning = '';
                this.reasoningDisplayText = null;
                this.initialTime = new Date();
                this.startTime = null;
                this.endTime = null;
            }
            this.updateDom(messageId);
            if (readReasoningSetting('reasoning').auto_expand && this.messageReasoningDetailsDom!.dataset.hasContent === 'true') this.messageReasoningDetailsDom!.open = true;
        }
        getDuration(): number | null {
            return this.startTime && this.endTime ? this.endTime.getTime() - this.startTime.getTime() : null;
        }
        updateReasoning(messageId: number, value: string | null = null, { persist = false, allowReset = false } = {}): boolean {
            const chat = reasoningChat();
            if (messageId == -1 || !chat[messageId]) return false;
            value = allowReset ? value ?? this.reasoning : value || this.reasoning;
            value = trimReasoningSpaces(value);
            if (!chat[messageId].extra) chat[messageId].extra = {};
            const extra = chat[messageId].extra!;
            const changed = extra.reasoning !== value;
            if (typeof host.getReasoningRegexedString !== 'function') return unsupported('ReasoningHandler (REASONING regex context is not bound)');
            this.reasoning = host.getReasoningRegexedString(value ?? '');
            const state = handlerState.get(this)!;
            this.type = state.parsing || state.messageStart ? ReasoningType.Parsed : ReasoningType.Model;
            if (persist) {
                extra.reasoning = this.reasoning;
                extra.reasoning_duration = this.getDuration();
                extra.reasoning_type = this.type;
            }
            return changed;
        }
        async process(messageId: number, mesChanged: boolean | undefined, promptReasoning?: ReasoningPrefix): Promise<void> {
            mesChanged = autoParseReasoning(this, messageId, mesChanged, promptReasoning);
            const state = handlerState.get(this)!;
            if (!this.reasoning && !state.hidden) return;
            const changed = this.updateReasoning(messageId, null, { persist: true });
            if ((state.hidden || changed) && this.state === ReasoningState.None) {
                this.state = ReasoningState.Thinking;
                this.startTime = this.initialTime;
            }
            if ((state.hidden || !changed) && mesChanged && this.state === ReasoningState.Thinking) {
                this.endTime = new Date();
                await this.finish(messageId);
            }
        }
        async finish(messageId: number): Promise<void> {
            if (this.state === ReasoningState.None) return;
            if (this.startTime !== null && this.endTime === null) this.endTime = new Date();
            if (this.state === ReasoningState.Thinking) {
                this.state = handlerState.get(this)!.hidden ? ReasoningState.Hidden : ReasoningState.Done;
                this.updateReasoning(messageId, null, { persist: true });
                await host.eventSource.emit(host.events.STREAM_REASONING_DONE, this.reasoning, this.getDuration(), messageId, this.state);
            }
            this.updateDom(messageId);
        }
        updateDom(messageId: number) {
            checkReasoningDom(this, messageId);
            const set = setReasoningDataset;
            this.messageDom!.classList.toggle('reasoning', this.state !== ReasoningState.None);
            set(this.messageDom!, 'reasoningState', this.state !== ReasoningState.None ? this.state : null);
            set(this.messageReasoningDetailsDom!, 'state', this.state);
            set(this.messageReasoningDetailsDom!, 'type', this.type);
            // The isolated semantic display has no upstream visibility CSS.
            this.messageReasoningDetailsDom!.hidden = this.state === ReasoningState.None || this.state === ReasoningState.Hidden && !readReasoningSetting('reasoning').show_hidden;
            const raw = this.reasoningDisplayText ?? this.reasoning;
            const text = trimReasoningSpaces(raw);
            const stored = Boolean(this.reasoningDisplayText || this.reasoning);
            const content = Boolean(String(raw ?? '').trim());
            set(this.messageReasoningDetailsDom!, 'hasContent', content ? 'true' : null);
            const formatted = host.formatReasoningMessage(text, messageId);
            if (reasoningSettings!.streamFadeIn) host.applyReasoningStreamFadeIn(this.messageReasoningContentDom, formatted);
            else this.messageReasoningContentDom!.innerHTML = formatted;
            const button = this.messageDom!.querySelector<HTMLElement>('.mes_edit_add_reasoning')!;
            button.title = this.state === ReasoningState.Hidden || stored && !content
                ? host.i18n.t`Hidden reasoning - Add reasoning block` : host.i18n.t`Add reasoning block`;
            if (this.state === ReasoningState.Hidden) this.messageReasoningDetailsDom!.open = false;
            updateReasoningTime(this);
        }
    }
    function autoParseReasoning(handler: ReasoningHandler, messageId: number, mesChanged: boolean | undefined, promptReasoning?: ReasoningPrefix): boolean | undefined {
        const settings = readReasoningSetting('reasoning');
        if (!settings.auto_parse) return;
        if (!settings.prefix || !settings.suffix) return mesChanged;
        const message = reasoningChat()[messageId];
        if (!message) return mesChanged;
        const state = handlerState.get(handler)!;
        const target = promptReasoning?.prefixIncomplete ? promptReasoning.prefixReasoningFormatted + message.mes : message.mes;
        if (state.messageStart) {
            message.mes = trimReasoningSpaces(target.slice(state.messageStart));
            return mesChanged;
        }
        if (handler.state === ReasoningState.None || state.hidden) {
            if (target.startsWith(settings.prefix) && target.length > settings.prefix.length) {
                state.parsing = true;
                handler.state = ReasoningState.Thinking;
                handler.startTime = handler.startTime ?? handler.initialTime;
                handler.endTime = null;
            }
        }
        if (!state.parsing) return mesChanged;
        handler.reasoning = target.slice(settings.prefix.length);
        message.mes = '';
        if (handler.reasoning.includes(settings.suffix)) {
            handler.reasoning = handler.reasoning.slice(0, handler.reasoning.indexOf(settings.suffix));
            const messageStart: number = target.indexOf(settings.suffix) + settings.suffix.length;
            state.messageStart = messageStart;
            message.mes = trimReasoningSpaces(target.slice(messageStart));
            state.parsing = false;
        }
        return message.mes.length ? mesChanged : false;
    }
    function checkReasoningDom(handler: ReasoningHandler, messageId: number) {
        if (handler.messageDom !== null && handler.messageDom.getAttribute('mesid') !== messageId.toString()) handler.messageDom = null;
        if (handler.messageDom === null) {
            handler.messageDom = w.document.querySelector(`#chat .mes[mesid="${messageId}"]`);
            if (handler.messageDom === null) throw Error('message dom does not exist');
        }
        if (handler.messageReasoningDetailsDom === null) handler.messageReasoningDetailsDom = handler.messageDom!.querySelector('.mes_reasoning_details');
        if (handler.messageReasoningContentDom === null) handler.messageReasoningContentDom = handler.messageDom!.querySelector('.mes_reasoning');
        if (handler.messageReasoningHeaderDom === null) handler.messageReasoningHeaderDom = handler.messageDom!.querySelector('.mes_reasoning_header_title');
    }
    function updateReasoningTime(handler: ReasoningHandler) {
        const element = handler.messageReasoningHeaderDom!;
        const duration = handler.getDuration();
        let data: string | null = null, title = '';
        if (duration) {
            const seconds = w.moment.duration(duration).asSeconds();
            const locale = host.getContext()?.getCurrentLocale?.() ?? host.i18n.getCurrentLocale();
            const durationStr = w.moment.duration(duration).locale(locale).humanize({ s: 50, ss: 3 });
            element.textContent = host.i18n.t`Thought for ${durationStr}`;
            data = String(seconds);
            title = `${seconds} seconds`;
        } else if ([ReasoningState.Done, ReasoningState.Hidden].includes(handler.state)) {
            element.textContent = host.i18n.t`Thought for some time`;
            data = 'unknown';
        } else {
            element.textContent = host.i18n.t`Thinking...`;
        }
        if (handler.type && handler.type !== ReasoningType.Model) title = `${title} [${host.i18n.translate(handler.type)}]`.trim();
        element.title = title;
        setReasoningDataset(handler.messageReasoningDetailsDom!, 'duration', data);
        setReasoningDataset(element, 'duration', data);
    }
    const reasoning = {
        DEFAULT_REASONING_TEMPLATE,
        ReasoningType,
        ReasoningState,
        ReasoningHandler,
        updateReasoningUI(messageIdOrElement: number | HTMLElement | ArrayLike<HTMLElement>, { reset = false } = {}) {
            new ReasoningHandler().initHandleMessage(messageIdOrElement, { reset });
        },
        isHiddenReasoningModel(): boolean {
            if (!reasoningSettings) return unsupported('isHiddenReasoningModel (reasoning settings are not loaded)');
            if (reasoningSettings.mainApi !== 'openai') return false;
            if (typeof host.getChatCompletionModel !== 'function') return unsupported('isHiddenReasoningModel (Chat Completion model snapshot is not bound)');
            const model = host.getChatCompletionModel() || '';
            return ['gpt-4.5', 'o1', 'o3', 'gemini-2.0-flash-thinking-exp', 'gemini-2.0-pro-exp'].some(prefix => model.startsWith(prefix));
        },
        extractReasoningSignatureFromData(data: any, { mainApi = null, chatCompletionSource = null }: any = {}) {
            const api = mainApi ?? reasoningSettings?.mainApi;
            if (api == null) return unsupported('extractReasoningSignatureFromData (reasoning settings are not loaded)');
            if (api !== 'openai') return null;
            const source = chatCompletionSource ?? reasoningSettings?.source;
            if (source == null) return unsupported('extractReasoningSignatureFromData.chatCompletionSource');
            const isGemini = source === 'makersuite' || source === 'vertexai';
            if (source !== 'openrouter' && !isGemini) return null;
            if (source === 'openrouter' && Array.isArray(data?.choices?.[0]?.message?.reasoning_details)) {
                for (const detail of data.choices[0].message.reasoning_details) {
                    if (!/^tool_/.test(detail.id) && detail.type === 'reasoning.encrypted' && detail.data) return detail.data;
                }
            }
            // Preserve the source forEach-return behavior: direct Gemini parts
            // do not return a signature from this function.
            if (isGemini && Array.isArray(data?.responseContent?.parts)) {
                data.responseContent.parts.forEach((part: any) => {
                    if (part.thoughtSignature && typeof part.text === 'string') return part.thoughtSignature;
                });
            }
            return null;
        },
        extractReasoningFromData(data: any, { mainApi = null, ignoreShowThoughts = false, textGenType = null, chatCompletionSource = null }: any = {}) {
            const api = mainApi ?? reasoningSettings?.mainApi;
            if (api == null) return unsupported('extractReasoningFromData (reasoning settings are not loaded)');
            if (api === 'textgenerationwebui') {
                const type = textGenType ?? reasoningSettings?.textGenType;
                if (type == null) return unsupported('extractReasoningFromData.textGenType');
                if (type === 'openrouter') return data?.choices?.[0]?.reasoning ?? '';
                if (type === 'ollama') return data?.thinking ?? '';
                return '';
            }
            if (api !== 'openai') return '';
            if (!ignoreShowThoughts) {
                if (!reasoningSettings) return unsupported('extractReasoningFromData.showThoughts');
                if (!reasoningSettings.showThoughts) return '';
            }
            const source = chatCompletionSource ?? reasoningSettings?.source;
            if (source == null) return unsupported('extractReasoningFromData.chatCompletionSource');
            const message = data?.choices?.[0]?.message;
            if (['deepseek', 'xai'].includes(source)) return message?.reasoning_content ?? '';
            if (source === 'openrouter') return message?.reasoning ?? message?.reasoning_content ?? '';
            if (['makersuite', 'vertexai'].includes(source)) return data?.responseContent?.parts?.filter((part: any) => part.thought)?.map((part: any) => part.text)?.join('\n\n') ?? '';
            if (source === 'claude') return data?.content?.filter((part: any) => part.type === 'thinking')?.map((part: any) => part.thinking)?.join('\n\n') ?? '';
            if (source === 'mistralai') return message?.content?.[0]?.thinking?.map((part: any) => part.text)?.filter((text: any) => text)?.join('\n\n') ?? '';
            if (['aimlapi', 'pollinations', 'moonshot', 'cometapi', 'chutes', 'electronhub', 'nanogpt', 'siliconflow', 'zai', 'workers_ai', 'fireworks', 'custom'].includes(source)) return message?.reasoning_content ?? message?.reasoning ?? '';
            return '';
        },
        parseReasoningFromString(str: string, { strict = true } = {}, template: { prefix: string; suffix: string } | null = null): { reasoning: string; content: string } | null {
            template = template ?? readReasoningSetting('reasoning');
            if (!template!.prefix || !template!.suffix) return null;
            try {
                const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const regex = new RegExp(`${strict ? '^\\s*?' : ''}${escape(template!.prefix)}(.*?)${escape(template!.suffix)}`, 's');
                let didReplace = false;
                let reasoning = '';
                let content = String(str).replace(regex, (_match, capture: string) => { didReplace = true; reasoning = capture; return ''; });
                if (didReplace && readReasoningSetting('trimSpaces')) { reasoning = reasoning.trim(); content = content.trim(); }
                return { reasoning, content };
            } catch (error) {
                host.diagnostic?.(error);
                return null;
            }
        },
        formatReasoning(reasoning: string, content: string, template: { prefix: string; suffix: string; separator?: string } | null = null): { formatted: string; contentOnly: string } {
            template = template ?? readReasoningSetting('reasoning');
            if (!reasoning || !template!.prefix || !template!.suffix) return { formatted: content, contentOnly: content };
            // Source substituteParams is available on the installed script
            // context. Standalone compatibility callers still support literal
            // templates, while macro-bearing templates fail closed.
            const substitute = typeof host.getContext === 'function' ? host.getContext()?.substituteParams : undefined;
            const expand = (value: string) => {
                if (typeof substitute === 'function') return substitute(value);
                if (value.includes('{{') || /<(?:USER|BOT|CHAR|CHARIFNOTGROUP|GROUP)>/i.test(value)) return unsupported('substituteParams (native macro evaluation context is not bound)');
                return value;
            };
            const prefix = expand(template!.prefix || '');
            const suffix = expand(template!.suffix || '');
            const separator = expand(template!.separator || '');
            return { formatted: `${prefix}${reasoning}${suffix}${separator}${content}`, contentOnly: content };
        },
        removeReasoningFromString(str: string): string {
            const settings = readReasoningSetting('reasoning');
            if (!settings.auto_parse) return str;
            return reasoning.parseReasoningFromString(str)?.content ?? str;
        },
        parseReasoningInSwipes(swipes: any, swipeInfoArray: any, duration: number | null) {
            if (!readReasoningSetting('reasoning').auto_parse) return;
            if (!Array.isArray(swipes) || !Array.isArray(swipeInfoArray) || swipes.length !== swipeInfoArray.length) return;
            for (let index = 0; index < swipes.length; index++) {
                const parsed = reasoning.parseReasoningFromString(swipes[index]);
                if (!parsed) continue;
                if (typeof host.getReasoningRegexedString !== 'function') return unsupported('parseReasoningInSwipes (REASONING regex context is not bound)');
                // Source applies REASONING placement to the remaining content,
                // not the captured thought, even when no block matched.
                swipes[index] = host.getReasoningRegexedString(parsed.content);
                swipeInfoArray[index].extra.reasoning = parsed.reasoning;
                swipeInfoArray[index].extra.reasoning_duration = duration;
                swipeInfoArray[index].extra.reasoning_type = ReasoningType.Parsed;
            }
        },
    };
    Object.defineProperty(reasoning, 'initialize', { value: async () => {
        const settings = await host.request('reasoning.settings', {});
        reasoningSettings = Object.freeze({ ...settings, ...(settings?.templates ? { templates: Object.freeze([...settings.templates]) } : {}), ...(settings?.reasoning ? { reasoning: Object.freeze({ ...settings.reasoning }) } : {}) });
    } });
    Object.defineProperty(reasoning, 'getMainApi', { value: () => {
        if (!reasoningSettings) return unsupported('main_api (reasoning settings are not loaded)');
        return reasoningSettings.mainApi;
    } });
    // Internal, read-only projection used by static browser rows.
    Object.defineProperty(reasoning, 'getDisplaySettings', { value: () => {
        readReasoningSetting('reasoning');
        readReasoningSetting('trimSpaces');
        return reasoningSettings;
    } });
    // Upstream's UTF-8 byte fallback, not model tokenization or provider usage.
    const CHARACTERS_PER_TOKEN_RATIO = 3.35;
    const guesstimate = (text: string) => {
        if (typeof text !== 'string') return 0;
        let bytes = 0;
        for (let index = 0; index < text.length; index++) {
            const code = text.charCodeAt(index);
            if (code < 0x80) bytes++;
            else if (code < 0x800) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
                bytes += 4;
                index++;
            } else bytes += 3; // Includes TextEncoder's replacement for lone surrogates.
        }
        return Math.ceil(bytes / CHARACTERS_PER_TOKEN_RATIO);
    };
    const getTokenCount = (text: string, padding = 0) => {
        if (typeof text !== 'string' || !text.length) return 0;
        if (typeof padding !== 'number' || !Number.isFinite(padding)) throw new TypeError('Token padding must be a finite number.');
        return guesstimate(text) + padding;
    };
    type TokenCountJob = { text: string; padding?: number; bytes: number; resolve: (count: number) => void; reject: (error: unknown) => void };
    const tokenCounts = new Set<TokenCountJob>();
    let tokenRequests = 0, tokenBytes = 0;
    function drainTokenCounts() {
        while (tokenRequests < 4 && tokenCounts.size) {
            const job = tokenCounts.values().next().value!;
            tokenCounts.delete(job);
            tokenRequests++;
            void (async () => {
                // Yield before the bridge call so synchronous rejection cannot recursively drain a long queue.
                await Promise.resolve();
                try {
                    const result = await host.request('tokens.count', { text: job.text, ...(job.padding === undefined ? {} : { padding: job.padding }) });
                    if (typeof result !== 'number' || !Number.isFinite(result)) throw new TypeError('Token count response must be a finite number.');
                    job.resolve(result);
                } catch (error) {
                    job.reject(error);
                } finally {
                    tokenRequests--;
                    tokenBytes -= job.bytes;
                    drainTokenCounts();
                }
            })();
        }
    }
    async function getTokenCountAsync(text: string, padding?: number): Promise<number> {
        if (typeof text !== 'string' || !text.length) return 0;
        if (padding !== undefined && (typeof padding !== 'number' || !Number.isFinite(padding))) throw new TypeError('Token padding must be a finite number.');
        if (host.browserDataEnabled !== true) return getTokenCount(text, padding);
        const maxBytes = 1_048_576;
        if (text.length > maxBytes) throw new RangeError('Token text exceeds 1 MiB of UTF-8.');
        let bytes = 0;
        for (let index = 0; index < text.length; index++) {
            const code = text.charCodeAt(index);
            if (code < 0x80) bytes++;
            else if (code < 0x800) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
                bytes += 4;
                index++;
            } else bytes += 3;
            if (bytes > maxBytes) throw new RangeError('Token text exceeds 1 MiB of UTF-8.');
        }
        if (tokenCounts.size + tokenRequests >= 4096 || tokenBytes + bytes > 67_108_864) throw new RangeError('Token count queue exceeds 4096 inputs or 64 MiB of UTF-8.');
        tokenBytes += bytes;
        return new Promise<number>((resolve, reject) => {
            tokenCounts.add({ text, padding, bytes, resolve, reject });
            drainTokenCounts();
        });
    }
    class Prompt {
    [key: string]: any;
    enabled: any; marker: any;
    constructor(props: any = {}) {
        for (const key of ['identifier', 'role', 'content', 'name', 'system_prompt', 'position', 'injection_depth', 'injection_position', 'forbid_overrides']) this[key] = props[key];
        this.extension = props.extension ?? false;
        this.injection_order = props.injection_order ?? 100;
        this.injection_trigger = props.injection_trigger ?? [];
    }
    }
    class PromptCollection {
        collection: Prompt[] = [];
        overriddenPrompts: string[] = [];
        constructor(...prompts: Prompt[]) { this.add(...prompts); }
        checkPromptInstance(...prompts: Prompt[]) {
            for (const prompt of prompts) if (!(prompt instanceof Prompt)) throw Error('Only Prompt instances can be added to PromptCollection');
        }
        add(...prompts: Prompt[]) { this.checkPromptInstance(...prompts); this.collection.push(...prompts); }
        set(prompt: Prompt, position: number) { this.checkPromptInstance(prompt); this.collection[position] = prompt; }
        get(identifier: string) { return this.collection.find(prompt => prompt.identifier === identifier); }
        index(identifier: string) { return this.collection.findIndex(prompt => prompt.identifier === identifier); }
        has(identifier: string) { return this.index(identifier) !== -1; }
        override(prompt: Prompt, position: number) { this.set(prompt, position); this.overriddenPrompts.push(prompt.identifier); }
    }
    class SlashCommandEnumValue {
        constructor(public value: string, public description: string | null = null, public type: string | null = 'enum', public typeIcon = '◊', public matchProvider: any = null, public valueProvider: any = null, public makeSelectable = false) { this.type = type ?? 'enum'; }
        toString() { return this.value; }
    }
    const enumTypes: any = Object.fromEntries(['enum', 'command', 'namedArgument', 'variable', 'qr', 'macro', 'number', 'name'].map(key => [key, key]));
    enumTypes.getBasedOnIndex = function (index: number) { const keys = Object.keys(this); return this[keys[(index ?? 0) % keys.length]]; };
    const enumIcons: any = {
        default: '◊', variable: '𝑥', localVariable: 'L', globalVariable: 'G', scopeVariable: 'S', character: '👤', group: '🧑‍🤝‍🧑', persona: '🧙‍♂️', qr: 'QR', closure: '𝑓', macro: '{{', tag: '🏷️', world: '🌐', preset: '⚙️', file: '📄', message: '💬', reasoning: '💡', voice: '🎤', server: '🖥️', popup: '🗔', image: '🖼️', video: '🎥', key: '🔑', spinner: '♻️', stop: '🛑', true: '✔️', false: '❌', null: '🚫', undefined: '❓', boolean: '🔲', string: '📝', number: '1️⃣', array: '[]', enum: '📚', dictionary: '{}', system: '⚙️', user: '👤', assistant: '🤖', constant: '🔵', normal: '🟢', disabled: '❌', vectorized: '🔗',
        getStateIcon: (state: boolean) => state ? enumIcons.true : enumIcons.false,
        getWiStatusIcon: (entry: any) => entry.constant ? enumIcons.constant : entry.disable ? enumIcons.disabled : entry.vectorized ? enumIcons.vectorized : enumIcons.normal,
        getRoleIcon: (role: number) => ({ 0: enumIcons.system, 1: enumIcons.user, 2: enumIcons.assistant })[role] ?? enumIcons.default,
        getDataTypeIcon: (type: string) => enumIcons[type.replace(/\?$/, '')] ?? enumIcons.default,
    };
    const commonEnumProviders: any = {
        boolean: (mode = 'trueFalse') => () => {
            const values: Record<string, string[]> = { trueFalse: ['true', 'false'], onOff: ['on', 'off'], onOffToggle: ['on', 'off', 'toggle'] };
            if (!values[mode]) throw Error(`Invalid boolean enum provider mode: ${mode}`);
            return values[mode].map((value, index) => new SlashCommandEnumValue(value, null, 'macro', [enumIcons.true, enumIcons.false, enumIcons.boolean][index]));
        },
        types: () => ['string', 'number', 'boolean', 'array', 'object', 'null', 'undefined'].map(type => new SlashCommandEnumValue(type, null, undefined, enumIcons[type === 'object' ? 'dictionary' : type])),
        messageRoles: () => ['user', 'assistant', 'system'].map(role => new SlashCommandEnumValue(role, null, 'enum', enumIcons[role])),
    };
    const enumChatSnapshot = (name: string) => {
        if (typeof host.getChatSnapshot !== 'function') return unsupported(`commonEnumProviders.${name} (complete authorized chat snapshot is not bound)`);
        return host.getChatSnapshot();
    };
    commonEnumProviders.variables = (...type: any[]) => (_executor: any, scope: any) => {
        const types = type.flat(), all = types.includes('all'), seen = new Set<string>();
        const result: SlashCommandEnumValue[] = [];
        const append = (names: string[], kind: string, icon: string) => {
            for (const name of names) if (!seen.has(name)) {
                seen.add(name); result.push(new SlashCommandEnumValue(name, null, kind, icon));
            }
        };
        if (all || types.includes('scope')) append(scope.allVariableNames, enumTypes.variable, enumIcons.scopeVariable);
        for (const [type, source, kind, icon] of [
            ['local', 'chat', enumTypes.name, enumIcons.localVariable],
            ['global', 'global', enumTypes.macro, enumIcons.globalVariable],
        ]) if (all || types.includes(type)) {
            if (typeof host.readVariables !== 'function') return unsupported(`commonEnumProviders.variables (authorized ${type} variables are not bound)`);
            append(Object.keys(host.readVariables(source)), kind, icon);
        }
        return result;
    };
    commonEnumProviders.numbersAndVariables = (executor: any, scope: any) => [
        ...commonEnumProviders.variables('all')(executor, scope),
        new SlashCommandEnumValue('any variable name', null, enumTypes.variable, enumIcons.variable, (input: string) => /^\w*$/.test(input), (input: string) => input),
        new SlashCommandEnumValue('any number', null, enumTypes.number, enumIcons.number, (input: string) => input == '' || !Number.isNaN(Number(input)), (input: string) => input),
    ];
    commonEnumProviders.messages = ({ allowIdAfter = false, allowVars = false } = {}) => (executor: any, scope: any) => {
        const { chat } = enumChatSnapshot('messages');
        const nameFilter = executor.namedArgumentList.find((argument: any) => argument.name == 'name')?.value || '';
        const result = chat.map((message: any, index: number) => new SlashCommandEnumValue(String(index), `${message.name}: ${message.mes}`, enumTypes.number,
            message.is_user ? enumIcons.user : message.is_system ? enumIcons.system : enumIcons.assistant))
            .filter((value: SlashCommandEnumValue) => !nameFilter || value.description!.startsWith(`${nameFilter}:`));
        if (allowIdAfter) result.push(new SlashCommandEnumValue(String(chat.length), '>> After Last Message >>', enumTypes.enum, '➕'));
        if (allowVars) result.push(...commonEnumProviders.variables('all')(executor, scope));
        return result;
    };
    commonEnumProviders.messageMedia = () => (executor: any) => {
        const { chat } = enumChatSnapshot('messageMedia');
        const id = Number(executor.namedArgumentList.find((argument: any) => ['mesId', 'id'].includes(argument.name))?.value || '');
        if (isNaN(id) || id < 0 || id >= chat.length) return [];
        const message = chat[id];
        if (!Array.isArray(message?.extra?.media)) return [];
        return message.extra.media.map((media: any, index: number) => new SlashCommandEnumValue(String(index), media.title || message.extra.title || '[Untitled]', enumTypes.enum, enumIcons[media.type] || enumIcons.file));
    };
    commonEnumProviders.messageNames = () => {
        const seen = new Map<string, Set<string>>();
        const names = enumChatSnapshot('messageNames').chat.map((message: any) => ({ name: message.name, icon: message.is_user ? enumIcons.user : enumIcons.assistant }))
            .filter(({ name, icon }: { name: string; icon: string }) => {
                const icons = seen.get(name);
                if (icons?.has(icon)) return false;
                if (icons) icons.add(icon); else seen.set(name, new Set([icon]));
                return true;
            });
        const normalize = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        return names.sort((a: { name: string }, b: { name: string }) => a.name && b.name ? normalize(a.name).localeCompare(normalize(b.name)) : a.name?.localeCompare(b.name))
            .map(({ name, icon }: { name: string; icon: string }) => new SlashCommandEnumValue(name, null, null, icon));
    };
    commonEnumProviders.injects = () => {
        const injections = enumChatSnapshot('injects').chatMetadata.script_injects;
        if (!injections) return [];
        const positions: Record<number, string> = { [-1]: 'NONE', 0: 'IN_PROMPT', 1: 'IN_CHAT', 2: 'BEFORE_PROMPT' };
        return Object.entries(injections).map(([id, value]) => {
            const inject = value as any;
            return new SlashCommandEnumValue(id, `${enumIcons.getRoleIcon(inject.role ?? 0)}[Inject](${positions[inject.position] ?? 'unknown'}, depth: ${inject.depth}, scan: ${inject.scan ?? false}) ${inject.value}`, enumTypes.enum, '💉');
        });
    };
    commonEnumProviders.personas = ({ allowPersonaKey = false } = {}) => () => {
        if (!personaSettings) return unsupported('commonEnumProviders.personas (source Persona settings are not loaded or authorized)');
        const entries = Object.entries(personaSettings.personas as Record<string, string>);
        const counts = allowPersonaKey ? new Map<string, number>() : undefined;
        if (counts) for (const [, name] of entries) counts.set(name, (counts.get(name) ?? 0) + 1);
        return entries.map(([key, name]) => {
            const useKey = (counts?.get(name) ?? 0) > 1;
            return new SlashCommandEnumValue(useKey ? key : name, useKey ? name : null, enumTypes.name, enumIcons.persona);
        });
    };
    commonEnumProviders.worlds = () => worldState().names.map((name: string) => new SlashCommandEnumValue(name, null, enumTypes.name, enumIcons.world));
    let enumGroups: { id: string; name: string; members: string[]; chats?: string[]; disabled_members?: string[]; generation_mode?: number }[] | undefined;
    const groupDocument = w.document, groupRoot = groupDocument?.documentElement;
    let groupsRetired = false;
    if (groupDocument?.defaultView === w && typeof w.addEventListener === 'function') {
        const retireGroups = () => { groupsRetired = true; };
        w.addEventListener('pagehide', retireGroups, { once: true });
        w.addEventListener('freeze', retireGroups, { once: true });
    }
    const assertGroupOwner = () => {
        if (host.sourceGroups !== true || !enumGroups || groupsRetired || !groupDocument || w.document !== groupDocument
            || groupDocument.defaultView !== w || groupDocument.documentElement !== groupRoot || w.parent !== w
            || typeof host.isSourceGroupActive === 'function' && !host.isSourceGroupActive()) return unsupported('group queries (approved owning browser catalog is not active)');
    };
    const groupModule = {
        group_activation_strategy: { NATURAL: 0, LIST: 1, MANUAL: 2, POOLED: 3 },
        group_generation_mode: { SWAP: 0, APPEND: 1, APPEND_DISABLED: 2 },
        DEFAULT_AUTO_MODE_DELAY: 5,
        get groups() { assertGroupOwner(); return enumGroups!; },
        async openGroupChat(groupId: string, chatId: string) {
            assertGroupOwner();
            if (!chatId || !enumGroups!.find(group => group.id === groupId)?.chats?.includes(chatId)) return;
            await host.openSourceChat({ groupId }, chatId);
        },
        get is_group_generating() { assertGroupOwner(); return host.getGroupGenerating(); },
        async regenerateGroup() {
            assertGroupOwner();
            if (typeof host.sourceGeneration?.regenerateGroup !== 'function') return unsupported('regenerateGroup (approved browser source generation is not bound)');
            return host.sourceGeneration.regenerateGroup();
        },
        get selected_group() {
            assertGroupOwner();
            const id = host.getContext().groupId ?? null;
            assertGroupOwner();
            return id;
        },
        getGroupChatNames(groupId: unknown) {
            assertGroupOwner();
            const group = enumGroups!.find(group => group.id === groupId);
            return group ? [...group.chats!] : [];
        },
        async getGroupPastChats(groupId?: unknown) {
            assertGroupOwner();
            const group = enumGroups!.find(group => group.id === groupId);
            if (!group) return [];
            const chats = await host.request('history.brief', { groupId: group.id });
            assertGroupOwner();
            if (!Array.isArray(chats)) throw Error('Invalid source group history response.');
            return chats;
        },
        getGroupMembers(groupId?: unknown) {
            assertGroupOwner();
            const context = host.getContext();
            const selected = groupId === undefined ? context.groupId ?? null : groupId;
            const group = enumGroups!.find(group => group.id === selected);
            const members = group?.members.map(member => context.characters.find((character: any) => character.avatar === member)) ?? [];
            assertGroupOwner();
            return members;
        },
        getGroupNames() {
            assertGroupOwner();
            const context = host.getContext(), selected = context.groupId ?? null;
            const members = selected ? enumGroups!.find(group => group.id == selected)?.members : undefined;
            const names = Array.isArray(members) ? members.map(member => context.characters.find((character: any) => character.avatar === member)?.name).filter(name => name) : [];
            assertGroupOwner();
            return names;
        },
        getGroupDepthPrompts(groupId?: unknown, characterId?: unknown) {
            assertGroupOwner();
            if (!groupId) return [];
            console.debug('getGroupDepthPrompts entered for group: ', groupId);
            const group = enumGroups!.find(group => group.id === groupId);
            if (!group || !Array.isArray(group.members) || !group.members.length || group.generation_mode === groupModule.group_generation_mode.SWAP) return [];
            const context = host.getContext();
            assertGroupOwner();
            const prompts: { text: string; depth: any; role: any }[] = [];
            for (const member of group.members) {
                const index = context.characters.findIndex((character: any) => character.avatar === member);
                const character = context.characters[index];
                if (index === -1 || !character) { console.debug(`Skipping missing member: ${member}`); continue; }
                if (group.disabled_members!.includes(member) && characterId !== index) { console.debug(`Skipping disabled group member: ${member}`); continue; }
                const text = host.baseChatReplace(character.data?.extensions?.depth_prompt?.prompt?.trim(), null, character.name) || '';
                assertGroupOwner();
                const depth = character.data?.extensions?.depth_prompt?.depth ?? 4;
                const role = character.data?.extensions?.depth_prompt?.role ?? 'system';
                if (text) prompts.push({ text, depth, role });
            }
            assertGroupOwner();
            return prompts;
        },
        getGroupCharacterCardsLazy(groupId?: unknown, characterId?: unknown): Record<string, unknown> | null {
            assertGroupOwner();
            const group = enumGroups!.find(group => group.id === groupId);
            if (!group || !group.generation_mode || !Array.isArray(group.members) || !group.members.length) return null;
            const fields = host.getGroupCharacterCardsLazy(group, characterId);
            assertGroupOwner();
            if (!fields) return null;
            return Object.defineProperties({}, Object.fromEntries(Object.keys(fields).map(field => [field, {
                enumerable: true, configurable: true,
                get() { assertGroupOwner(); const value = fields[field]; assertGroupOwner(); return value; },
            }])));
        },
        getGroupCharacterCards(groupId?: unknown, characterId?: unknown) {
            const lazy = groupModule.getGroupCharacterCardsLazy(groupId, characterId);
            if (!lazy) return null;
            return { description: lazy.description, personality: lazy.personality, scenario: lazy.scenario, mesExamples: lazy.mesExamples };
        },
        findGroupMemberId(arg: any, full = false) {
            assertGroupOwner();
            const finish = (value?: any) => { assertGroupOwner(); return value; };
            arg = arg?.toString()?.trim();
            if (!arg) {
                console.warn('WARN: No argument provided for findGroupMemberId');
                return finish();
            }
            const context = host.getContext(), selected = context.groupId ?? null;
            const group = enumGroups!.find(group => group.id == selected);
            if (!group || !Array.isArray(group.members)) {
                console.warn('WARN: No group found for selected group ID');
                return finish();
            }
            const index = parseInt(arg);
            if (isNaN(index)) {
                const memberNames = group.members.map(avatar => ({
                    avatar,
                    name: context.characters.find((character: any) => character.avatar === avatar)?.name,
                    index: context.characters.findIndex((character: any) => character.avatar === avatar),
                }));
                if (typeof w.Fuse !== 'function') return unsupported('findGroupMemberId (offline Fuse library is unavailable)');
                const result = new w.Fuse(memberNames, { keys: ['avatar', 'name'] }).search(arg);
                if (!result.length) {
                    console.warn(`WARN: No group member found using string ${arg}`);
                    return finish();
                }
                const chid = result[0].item.index;
                if (chid === -1) {
                    console.warn(`WARN: No character found for group member ${arg}`);
                    return finish();
                }
                console.log(`Targeting group member ${chid} (${arg}) from search result`, result[0]);
                return finish(!full ? chid : { id: chid, ...result[0].item });
            }
            const avatar = group.members[index];
            if (avatar === undefined) {
                console.warn(`WARN: No group member found at index ${index}`);
                return finish();
            }
            const chid = context.characters.findIndex((character: any) => character.avatar === avatar);
            if (chid === -1) {
                console.warn(`WARN: No character found for group member ${avatar} at index ${index}`);
                return finish();
            }
            console.log(`Targeting group member ${avatar} at index ${index}`);
            return finish(!full ? chid : { id: chid, avatar, name: context.characters.find((character: any) => character.avatar === avatar)?.name, index });
        },
        getGroupAvatar: (group: unknown) => host.getGroupAvatar(group),
        getGroupBlock: (group: unknown) => host.getGroupBlock(group),
    };
    const entityEnumContext = (name: string, groups = false) => {
        if (typeof host.getContext !== 'function') return unsupported(`commonEnumProviders.${name} (authorized character snapshot is not bound)`);
        if (groups && !enumGroups) return unsupported(`commonEnumProviders.${name} (authorized group catalog is not loaded)`);
        const context = host.getContext();
        if (!context) return unsupported(`commonEnumProviders.${name} (authorized character snapshot is not bound)`);
        return context;
    };
    commonEnumProviders.characters = (mode = 'all') => () => {
        const context = entityEnumContext('characters', ['all', 'group'].includes(mode));
        return [
            ...(['all', 'character'].includes(mode) ? context.characters.map((character: any) => new SlashCommandEnumValue(character.name, null, enumTypes.name, enumIcons.character)) : []),
            ...(['all', 'group'].includes(mode) ? enumGroups!.map(group => new SlashCommandEnumValue(group.name, null, enumTypes.qr, enumIcons.group)) : []),
            ...(context.name2 === 'Assistant' ? [new SlashCommandEnumValue('Assistant', null, enumTypes.name, '🥸')] : []),
        ];
    };
    commonEnumProviders.groupMembers = (groupId?: string) => () => {
        const context = entityEnumContext('groupMembers', true);
        const group = enumGroups!.find(group => group.id === (groupId === undefined ? context.groupId : groupId));
        return group?.members.map((avatar, index) => {
            const character = context.characters.find((character: any) => character.avatar === avatar);
            return new SlashCommandEnumValue(String(index), character.name, enumTypes.enum, enumIcons.character);
        }) ?? [];
    };
    let enumSettings: { tags: { id: string; name: string }[]; tagMap: Record<string, string[]>; connectionProfiles: { name: string }[] } | undefined;
    const requireEnumSettings = (name: string): NonNullable<typeof enumSettings> => {
        if (!enumSettings) return unsupported(`commonEnumProviders.${name} (authorized enum settings are not loaded)`);
        return enumSettings;
    };
    commonEnumProviders.tags = (mode = 'all') => () => {
        const { tags, tagMap } = requireEnumSettings('tags');
        const assigned = mode === 'assigned' ? new Set(Object.values(tagMap).flat()) : null;
        return tags.filter(tag => mode === 'all' || mode === 'assigned' && assigned!.has(tag.id))
            .map(tag => new SlashCommandEnumValue(tag.name, null, enumTypes.command, enumIcons.tag));
    };
    const normalizeTagName = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    type TagCharacter = { name: string; avatar: string };
    type TagEntityContext = { characters: TagCharacter[]; characterId?: number; groupId?: string };
    const resolveTagEntityKey = (context: TagEntityContext, expanded: string, tagMap: Record<string, string[]>) => {
        const found: { index: number } | null = expanded ? host.findCharacter(expanded) : null;
        const entity = expanded
            ? (found ? context.characters[found.index] : enumGroups!.find(group => normalizeTagName(group.name) === normalizeTagName(expanded)))
            : context.groupId ? enumGroups!.find(group => group.id == context.groupId) : context.characters[context.characterId!];
        const key = entity && 'id' in entity ? entity.id : entity;
        const character = context.characters.find(card => card === key || card.avatar === key);
        // Unlike upstream, do not initialize a missing character assignment map.
        return character ? character.avatar : typeof key === 'string' && Object.hasOwn(tagMap, key) ? key : undefined;
    };
    commonEnumProviders.tagsForChar = (mode = 'all') => (executor: any, _scope: any) => {
        const name = executor.namedArgumentList.find((argument: any) => argument.name == 'name')?.value;
        if (host.isSlashClosure?.(name)) throw Error('Argument \'name\' does not support closures');
        const { tags, tagMap } = requireEnumSettings('tagsForChar');
        const context = entityEnumContext('tagsForChar', true);
        if (typeof context.substituteParams !== 'function' || typeof host.findCharacter !== 'function') return unsupported('tagsForChar (source macro and character lookup are not bound)');
        const expanded = context.substituteParams(name);
        const key = resolveTagEntityKey(context, expanded, tagMap);
        const assigned = key && Object.hasOwn(tagMap, key) ? tagMap[key].map(id => tags.find(tag => tag.id === id)).filter(Boolean) : [];
        return tags.filter(tag => mode === 'all' || mode === 'existing' && assigned.includes(tag) || mode === 'not-existing' && !assigned.includes(tag))
            .map(tag => new SlashCommandEnumValue(tag.name, null, enumTypes.command, enumIcons.tag));
    };
    commonEnumProviders.connectionProfiles = ({ includeNone = false } = {}) => () => [
        ...(includeNone ? [new SlashCommandEnumValue('<None>')] : []),
        ...requireEnumSettings('connectionProfiles').connectionProfiles.map(profile => new SlashCommandEnumValue(profile.name, null, enumTypes.name, enumIcons.server)),
    ];
    const commonEnumsModule = { enumIcons, commonEnumProviders, commonEnumMatchProviders: { folderEnum: (input: string, check: string, { trueOnEmpty = true } = {}) => !check ? false : !input ? trueOnEmpty : input.toLowerCase().startsWith(check.toLowerCase()) || check.toLowerCase().startsWith(input.toLowerCase()) } };
    Object.defineProperty(commonEnumsModule, 'initialize', { value: async () => {
        // Keep startup within the parent's four-resource concurrency limit.
        const groups = await host.request('groups.snapshot', {});
        const settings = await host.request('enums.snapshot', {});
        for (const group of groups) {
            Object.freeze(group.members);
            if (group.chats) Object.freeze(group.chats);
            if (group.disabled_members) Object.freeze(group.disabled_members);
            Object.freeze(group);
        }
        enumGroups = Object.freeze(groups) as typeof enumGroups;
        enumSettings = settings;
        host.publish?.('/scripts/group-chats.js', 'groups', enumGroups);
    } });
    commonEnumProviders.backgrounds = () => {
        if (typeof w.document?.querySelectorAll !== 'function') return unsupported('commonEnumProviders.backgrounds (browser DOM is not bound)');
        return Array.from(w.document.querySelectorAll('.bg_example'), (element: any) => new SlashCommandEnumValue(element.getAttribute('bgfile')))
            .filter(value => value.value?.length);
    };
    const ARGUMENT_TYPE = { STRING: 'string', NUMBER: 'number', RANGE: 'range', BOOLEAN: 'bool', VARIABLE_NAME: 'varname', CLOSURE: 'closure', SUBCOMMAND: 'subcommand', LIST: 'list', DICTIONARY: 'dictionary' };
    class SlashCommandArgument {
        typeList: string[]; enumList: SlashCommandEnumValue[];
        constructor(public description: string, types: string | string[], public isRequired = false, public acceptsMultiple = false, public defaultValue: any = null, enums: any = [], public enumProvider: any = null, public forceEnum = false) {
            this.typeList = types ? Array.isArray(types) ? types : [types] : [];
            this.isRequired = isRequired ?? false; this.acceptsMultiple = acceptsMultiple ?? false;
            this.enumList = (enums ? Array.isArray(enums) ? enums : [enums] : []).map((item: any) => item instanceof SlashCommandEnumValue ? item : new SlashCommandEnumValue(item));
            if (!this.enumList.length && this.typeList.length === 1 && this.typeList.includes(ARGUMENT_TYPE.BOOLEAN)) this.enumList = commonEnumProviders.boolean()();
        }
        static fromProps(p: any): SlashCommandArgument { return new SlashCommandArgument(p.description, p.typeList ?? [ARGUMENT_TYPE.STRING], p.isRequired ?? false, p.acceptsMultiple ?? false, p.defaultValue ?? null, p.enumList ?? [], p.enumProvider ?? null, p.forceEnum ?? false); }
    }
    class SlashCommandNamedArgument extends SlashCommandArgument {
        aliasList: string[];
        constructor(public name: string, description: string, types: string | string[], isRequired = false, acceptsMultiple = false, defaultValue: any = null, enums: any = [], aliases: string | string[] = [], enumProvider: any = null, forceEnum = false) {
            super(description, types, isRequired, acceptsMultiple, defaultValue, enums, enumProvider, forceEnum);
            this.aliasList = aliases ? Array.isArray(aliases) ? aliases : [aliases] : [];
        }
        static fromProps(p: any) { return new SlashCommandNamedArgument(p.name, p.description, p.typeList ?? [ARGUMENT_TYPE.STRING], p.isRequired ?? false, p.acceptsMultiple ?? false, p.defaultValue ?? null, p.enumList ?? [], p.aliasList ?? [], p.enumProvider ?? null, p.forceEnum ?? false); }
    }
    // Source SlashCommand help DOM. Dynamic enum providers and command callbacks
    // are never invoked by help rendering; approved extension help remains HTML.
    let helpStylesInstalled = false;
    const installHelpStyles = () => {
        if (helpStylesInstalled) return;
        const style = w.document.createElement('style');
        // Source style.css help rules, scoped to the source consumer containers.
        // No upstream stylesheet/SPA route or runtime network load is required.
        style.textContent = `
            .autoComplete, .autoComplete-details {
                --ac-color-background: var(--ac-style-color-background, rgb(32 32 32));
                --ac-color-text: var(--ac-style-color-text, rgb(204 204 204));
                --ac-color-argName: var(--ac-style-color-argName, rgb(171 209 239));
                --ac-color-type: var(--ac-style-color-type, rgb(131 199 177));
                --ac-color-cmd: var(--ac-style-color-cmd, rgb(219 219 173));
                --ac-color-symbol: var(--ac-style-color-symbol, rgb(115 156 211));
                --ac-color-string: var(--ac-style-color-string, rgb(190 146 122));
                --ac-color-number: var(--ac-style-color-number, rgb(188 205 170));
                --ac-color-variable: var(--ac-style-color-variable, rgb(131 193 252));
                --ac-color-comment: var(--ac-style-color-comment, rgb(122 151 90));
                --ac-color-keyword: var(--ac-style-color-keyword, rgb(182 137 190));
                box-sizing: border-box; max-width: 100%; min-width: 0; margin: 0;
                padding: .5em; list-style: none; text-align: left; line-height: 1.4;
                background: var(--ac-color-background); color: var(--ac-color-text);
                border: 1px solid var(--ac-color-border, currentColor); border-radius: 3px;
            }
            .autoComplete { display: grid; grid-template-columns: 2.25em minmax(0, 1fr); row-gap: .25em; }
            .autoComplete > .item { display: contents; }
            .autoComplete > .item > .type { font-size: .8em; text-align: center; }
            .autoComplete > .item > .stopgap { display: none; }
            .autoComplete > .item > .help { grid-column: 2; min-width: 0; }
            .autoComplete > .item > .help > .helpContent { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .9em; opacity: .75; }
            .autoComplete > .item > .specs, .autoComplete-details > .specs { display: flex; gap: .5em; min-width: 0; }
            .autoComplete > .item > .specs { flex-wrap: wrap; align-items: baseline; }
            .autoComplete > .item > .specs > .name { min-width: 0; overflow-wrap: anywhere; }
            .autoComplete > .item > .specs > .body { display: flex; flex-wrap: wrap; gap: .5em; min-width: 0; }
            .autoComplete > .item .arguments { display: contents; }
            .autoComplete-details { display: flex; flex-direction: column; gap: .5em; }
            .autoComplete-details > .specs { flex-direction: column; padding: .25em .25em .5em; border-bottom: 1px solid var(--ac-color-border, currentColor); }
            .autoComplete-details .head { display: flex; align-items: center; gap: .5em; }
            .autoComplete-details .head > .name { flex: 1; font-weight: bold; overflow-wrap: anywhere; }
            .autoComplete-details .head > :is(.source, .rawQuotes) { padding: 0 .5em; cursor: help; }
            .autoComplete-details .source.isThirdParty { color: var(--ac-color-string); }
            .autoComplete-details .arguments { margin: 0; padding-left: 1.25em; }
            .autoComplete-details .argumentItem + .argumentItem { margin-top: .5em; }
            .autoComplete-details .argumentSpec { display: flex; flex-wrap: wrap; gap: .5em; }
            .autoComplete-details .argument-default { color: var(--ac-color-string); }
            .autoComplete-details .argument-default:before { content: " = "; color: var(--ac-color-text); }
            .autoComplete-details .argument-description { margin-left: .5em; font-size: .9em; overflow-wrap: anywhere; }
            .autoComplete-details .argumentSpec:has(.argument.optional) + .argument-description:before { content: "(optional) "; opacity: .5; }
            :is(.autoComplete > .item, .autoComplete-details) :is(.name, .argument, .argument-default, .returns, .alias) { font-family: var(--monoFontFamily, monospace); }
            :is(.autoComplete > .item, .autoComplete-details) .argument { cursor: help; overflow-wrap: anywhere; }
            :is(.autoComplete > .item, .autoComplete-details) .namedArgument:before { content: "["; }
            :is(.autoComplete > .item, .autoComplete-details) .namedArgument:after { content: "]"; }
            :is(.autoComplete > .item, .autoComplete-details) .namedArgument.optional:after { content: "]?"; }
            :is(.autoComplete > .item, .autoComplete-details) .unnamedArgument:before { content: "("; }
            :is(.autoComplete > .item, .autoComplete-details) .unnamedArgument.multiple:before { content: "...("; }
            :is(.autoComplete > .item, .autoComplete-details) .unnamedArgument:after { content: ")"; }
            :is(.autoComplete > .item, .autoComplete-details) .unnamedArgument.optional:after { content: ")?"; }
            :is(.autoComplete > .item, .autoComplete-details) .argument-name { color: var(--ac-color-argName); }
            :is(.autoComplete > .item, .autoComplete-details) .argument-name + :is(.argument-types, .argument-enums):before { content: "="; color: var(--ac-color-text); }
            :is(.autoComplete > .item, .autoComplete-details) .argument-types { color: var(--ac-color-type); }
            :is(.autoComplete > .item, .autoComplete-details) .argument-enums { color: var(--ac-color-string); }
            :is(.autoComplete > .item, .autoComplete-details) :is(.argument-type + .argument-type, .argument-enum + .argument-enum):before { content: "|"; color: var(--ac-color-text); }
            :is(.autoComplete > .item, .autoComplete-details) .returns:before { content: "=> "; color: var(--ac-color-symbol); }
            .autoComplete-details > :is(.help, .aliases) { padding: 0 .5em .5em; overflow-wrap: anywhere; }
            .autoComplete-details > .aliases:before { content: "(alias: "; }
            .autoComplete-details > .aliases:after { content: ")"; }
            .autoComplete-details .alias + .alias:before { content: ", "; }
            .autoComplete-details pre { max-width: 100%; margin: 0; overflow-x: auto; }
            .autoComplete-details pre > code { display: block; padding: .25em; tab-size: 4; }
            .autoComplete-details .hljs-title.function_ { color: var(--ac-color-cmd); }
            .autoComplete-details .hljs-string { color: var(--ac-color-string); }
            .autoComplete-details .hljs-number { color: var(--ac-color-number); }
            .autoComplete-details .hljs-variable { color: var(--ac-color-variable); }
            .autoComplete-details .hljs-property { color: var(--ac-color-argName); }
            .autoComplete-details :is(.hljs-punctuation, .hljs-pipe) { color: var(--ac-color-symbol); }
            .autoComplete-details .hljs-comment { color: var(--ac-color-comment); }
            .autoComplete-details :is(.hljs-abort, .hljs-keyword) { color: var(--ac-color-keyword); font-weight: bold; }
            .autoComplete-details .hljs-pipebreak { color: var(--ac-color-type); }
            .slashCommandBrowser { min-width: 0; max-width: 100%; }
            .slashCommandBrowser > .search > .searchLabel { display: flex; align-items: baseline; gap: .5em; margin-bottom: .5em; }
            .slashCommandBrowser .searchInput { flex: 1; min-width: 0; font: inherit; }
            .slashCommandBrowser > .commandContainer { display: flex; align-items: flex-start; gap: .5em; min-width: 0; }
            .slashCommandBrowser .commandContainer > .autoComplete { flex: 1; }
            .slashCommandBrowser .autoComplete > .item { cursor: pointer; }
            .slashCommandBrowser .autoComplete > .item.isFiltered { display: none; }
            .slashCommandBrowser .autoComplete > .item.selected > * { background: var(--ac-style-color-selectedBackground, rgb(32 57 92)); }
            .slashCommandBrowser .autoComplete-detailsWrap { flex: 0 1 40%; min-width: 0; }
            .slashCommandBrowser .autoComplete-details { max-height: 50vh; overflow-y: auto; }
            @media (max-width: 600px) {
                .slashCommandBrowser > .commandContainer { flex-direction: column; align-items: stretch; }
                .slashCommandBrowser .autoComplete-detailsWrap { flex-basis: auto; }
            }
        `;
        w.document.head.append(style);
        helpStylesInstalled = true;
    };
    const helpElement = (tag: string, classes: string, text?: string, title?: string): any => {
        const element = w.document.createElement(tag);
        element.className = classes;
        if (text !== undefined) element.textContent = text;
        if (title !== undefined) element.title = title;
        return element;
    };
    const helpArgument = (arg: SlashCommandArgument | SlashCommandNamedArgument, named: boolean, details: boolean) => {
        const item = helpElement(details ? 'div' : 'span', `argument ${named ? 'namedArgument' : 'unnamedArgument'}`);
        if (details) item.title = named
            ? (arg.isRequired ? popupT`Named argument` : popupT`Optional named argument`)
            : (arg.isRequired ? popupT`Unnamed argument` : popupT`Optional unnamed argument`);
        if (!arg.isRequired || (arg.defaultValue ?? false)) item.classList.add('optional');
        if (arg.acceptsMultiple) item.classList.add('multiple');
        if (named) item.append(helpElement('span', 'argument-name', (arg as SlashCommandNamedArgument).name, details ? popupT`${item.title} - Name` : undefined));
        const hasEnums = arg.enumList.length > 0;
        const choices = helpElement('span', hasEnums ? 'argument-enums' : 'argument-types', undefined,
            details ? (hasEnums ? popupT`${item.title} - Accepted values` : popupT`${item.title} - Accepted types`) : undefined);
        if (hasEnums) for (const value of arg.enumList) choices.append(helpElement('span', 'argument-enum', value.value));
        else for (const type of arg.typeList) choices.append(helpElement('span', 'argument-type', type));
        item.append(choices);
        if (!details) return item;
        const listItem = helpElement('li', 'argumentItem'), spec = helpElement('div', 'argumentSpec');
        spec.append(item);
        if (arg.defaultValue !== null) spec.append(helpElement('div', 'argument-default', arg.defaultValue.toString(), popupT`Default value`));
        const description = helpElement('div', 'argument-description'); description.innerHTML = arg.description;
        listItem.append(spec, description);
        return listItem;
    };
    class SlashCommand {
    [key: string]: any;
    name!: string; callback!: (...args: any[]) => any;
    splitUnnamedArgument = false; rawQuotes = false; aliases: string[] = [];
    namedArgumentList: SlashCommandNamedArgument[] = []; unnamedArgumentList: SlashCommandArgument[] = [];
    helpCache: Record<string, any> = {}; helpDetailsCache: Record<string, any> = {}; isExtension = false; isThirdParty = false;
    static fromProps(props: any) { return Object.assign(new this(), props); }
    renderHelpItem(key: string | null = null) {
        installHelpStyles();
        key = key ?? this.name;
        if (!this.helpCache[key]) {
            const item = helpElement('li', 'item'), specs = helpElement('span', 'specs');
            const name = helpElement('span', 'name monospace', '/');
            for (const char of key.split('')) name.append(helpElement('span', '', char));
            specs.append(name);
            const body = helpElement('span', 'body'), args = helpElement('span', 'arguments');
            for (const arg of this.namedArgumentList) args.append(helpArgument(arg, true, false));
            for (const arg of this.unnamedArgumentList) args.append(helpArgument(arg, false, false));
            body.append(args, helpElement('span', 'returns', this.returns ?? 'void')); specs.append(body);
            const help = helpElement('span', 'help'), content = helpElement('span', 'helpContent');
            content.innerHTML = this.helpString ?? '';
            const text = content.textContent; content.innerHTML = ''; content.textContent = text;
            help.append(content);
            item.append(helpElement('span', 'type monospace', '[/]'), specs, helpElement('span', 'stopgap', ''), help);
            this.helpCache[key] = item;
        }
        return this.helpCache[key].cloneNode(true);
    }
    renderHelpDetails(key: string | null = null) {
        installHelpStyles();
        key = key ?? this.name;
        if (!this.helpDetailsCache[key]) {
            const fragment = w.document.createDocumentFragment(), specs = helpElement('div', 'specs'), head = helpElement('div', 'head');
            head.append(helpElement('div', 'name monospace', `/${key}`, popupT`Command name`));
            const source = helpElement('div', 'source fa-solid');
            if (this.isExtension) source.classList.add('isExtension', 'fa-cubes', this.isThirdParty ? 'isThirdParty' : 'isCore');
            else source.classList.add('isCore', 'fa-star-of-life');
            source.title = [this.isExtension ? 'Extension' : 'Core', this.isThirdParty ? 'Third Party' : (this.isExtension ? 'Core' : null), this.source].filter(Boolean).join('\n');
            head.append(source);
            if (this.rawQuotes) head.append(helpElement('div', 'rawQuotes fa-solid fa-quote-left', undefined, popupT`Does not alter quoted literal unnamed arguments. Pass raw=false argument to override.`));
            specs.append(head);
            const body = helpElement('div', 'body'), args = helpElement('ul', 'arguments');
            for (const arg of this.namedArgumentList ?? []) args.append(helpArgument(arg, true, true));
            for (const arg of this.unnamedArgumentList ?? []) args.append(helpArgument(arg, false, true));
            const returnType = this.returns ?? 'void';
            body.append(args, helpElement('span', 'returns', returnType, returnType === 'void' ? popupT`Command does not return anything` : popupT`Return value`));
            specs.append(body); fragment.append(specs);
            const help = helpElement('span', 'help'); help.innerHTML = this.helpString ?? 'NO DETAILS';
            for (const code of help.querySelectorAll('pre > code')) {
                code.classList.add('language-stscript');
                if (typeof w.hljs?.highlightElement !== 'function') return unsupported('SlashCommand.renderHelpDetails (browser highlighter is unavailable)');
                w.hljs.highlightElement(code);
            }
            fragment.append(help);
            const aliasList = [this.name, ...(this.aliases ?? [])].filter(name => name != key);
            if (aliasList.length) {
                const aliases = helpElement('span', 'aliases');
                for (const alias of aliasList) aliases.append(helpElement('span', 'alias', `/${alias}`));
                fragment.append(aliases);
            }
            this.helpDetailsCache[key] = fragment;
        }
        const fragment = w.document.createDocumentFragment();
        fragment.append(this.helpDetailsCache[key].cloneNode(true));
        return fragment;
    }
    }
    class AbstractEventTarget {
        listeners: Record<string, ((event: Event) => void)[]> = {};
        addEventListener(type: string, callback: (event: Event) => void, _options?: unknown): void {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(callback);
        }
        dispatchEvent(event: Event): boolean {
            if (!this.listeners[event.type] || this.listeners[event.type].length === 0) return true;
            this.listeners[event.type].forEach(listener => listener(event));
            return true;
        }
        removeEventListener(type: string, callback: (event: Event) => void, _options?: unknown): void {
            if (!this.listeners[type]) return;
            const index = this.listeners[type].indexOf(callback);
            if (index !== -1) this.listeners[type].splice(index, 1);
        }
    }
    class SlashCommandAbortSignal {
        isQuiet = false;
        paused = false;
        aborted = false;
        reason: string | null = null;
    }
    class SlashCommandAbortController extends AbstractEventTarget {
        readonly signal = new SlashCommandAbortSignal();
        abort(reason = 'No reason.', isQuiet = false): void {
            this.signal.isQuiet = isQuiet;
            this.signal.aborted = true;
            this.signal.reason = reason;
            this.dispatchEvent(new w.Event('abort'));
        }
        pause(reason = 'No reason.'): void {
            this.signal.paused = true;
            this.signal.reason = reason;
            this.dispatchEvent(new w.Event('pause'));
        }
        continue(reason = 'No reason.'): void {
            this.signal.paused = false;
            this.signal.reason = reason;
            this.dispatchEvent(new w.Event('continue'));
        }
    }
    class SlashCommandBreakController {
        isBreak = false;
        break() { this.isBreak = true; }
    }
    class SlashCommandNamedArgumentAssignment {
        start?: number;
        end?: number;
        name?: string;
        value?: any;
    }
    class SlashCommandUnnamedArgumentAssignment {
        start?: number;
        end?: number;
        value?: any;
    }
    const executorSources = new WeakMap<object, any>();
    class SlashCommandExecutor {
        injectPipe = true;
        start: number | undefined;
        end?: number;
        startNamedArgs?: number;
        endNamedArgs?: number;
        startUnnamedArgs?: number;
        endUnnamedArgs?: number;
        name = '';
        command?: any;
        namedArgumentList: SlashCommandNamedArgumentAssignment[] = [];
        unnamedArgumentList: SlashCommandUnnamedArgumentAssignment[] = [];
        parserFlags?: any;
        constructor(start?: number) { this.start = start; executorSources.set(this, host.utils.uuidv4()); }
        get source() { return executorSources.get(this); }
        set source(value: any) {
            executorSources.set(this, value);
            for (const argument of this.namedArgumentList.filter(argument => host.isSlashClosure?.(argument.value))) argument.value.source = value;
            for (const argument of this.unnamedArgumentList.filter(argument => host.isSlashClosure?.(argument.value))) argument.value.source = value;
        }
        get commandCount(): number {
            let count = 1;
            for (const argument of this.namedArgumentList) if (host.isSlashClosure?.(argument.value)) count += argument.value.commandCount;
            for (const argument of this.unnamedArgumentList) if (host.isSlashClosure?.(argument.value)) count += argument.value.commandCount;
            return count;
        }
        set onProgress(value: any) {
            const closures = [...this.namedArgumentList, ...this.unnamedArgumentList].filter(argument => host.isSlashClosure?.(argument.value)).map(argument => argument.value);
            for (const closure of closures) closure.onProgress = value;
        }
    }
    class SlashCommandBreakPoint extends SlashCommandExecutor {}
    class SlashCommandDebugController {
        stack: unknown[] = [];
        cmdStack: unknown[] = [];
        stepStack: boolean[] = [];
        isStepping = false;
        isSteppingInto = false;
        isSteppingOut = false;
        namedArguments?: unknown;
        unnamedArguments?: unknown;
        continuePromise?: Promise<boolean> | null;
        continueResolver?: (stepping: boolean) => void;
        onBreakPoint!: (closure: unknown, executor: unknown) => Promise<boolean>;
        testStepping(closure: unknown) { return this.stepStack[this.stack.indexOf(closure)]; }
        down(closure: unknown) { this.stack.push(closure); if (this.stepStack.length < this.stack.length) this.stepStack.push(this.isSteppingInto); }
        up() { this.stack.pop(); while (this.cmdStack.length > this.stack.length) this.cmdStack.pop(); this.stepStack.pop(); }
        setExecutor(executor: unknown) { this.cmdStack[this.stack.length - 1] = executor; }
        resume() { this.continueResolver?.(false); this.continuePromise = null; this.stepStack.forEach((_, index) => this.stepStack[index] = false); }
        step() { this.stepStack.forEach((_, index) => this.stepStack[index] = true); this.continueResolver?.(true); this.continuePromise = null; }
        stepInto() { this.isSteppingInto = true; this.stepStack.forEach((_, index) => this.stepStack[index] = true); this.continueResolver?.(true); this.continuePromise = null; }
        stepOut() { this.isSteppingOut = true; this.stepStack[this.stepStack.length - 1] = false; this.continueResolver?.(false); this.continuePromise = null; }
        async awaitContinue() { this.continuePromise ??= new Promise(resolve => { this.continueResolver = resolve; }); this.isStepping = await this.continuePromise; return this.isStepping; }
        async awaitBreakPoint(closure: unknown, executor: unknown) { this.isStepping = await this.onBreakPoint(closure, executor); return this.isStepping; }
    }
    // Source exception classes are pure modules; retain their live getters and constructor order.
    function slashErrorHint(text: string, index: number, line: number): string {
        const lineOffset = String(line).length;
        let lineStart = index, start = index, end = index, offset = 0, lineCount = 0;
        while (offset < 10000 && lineCount < 3 && start >= 0) {
            if (text[start] === '\n') lineCount++;
            if (lineCount === 0) lineStart--;
            offset++; start--;
        }
        if (text[start + 1] === '\n') start++;
        offset = 0;
        while (offset < 10000 && text[end] !== '\n') { offset++; end++; }
        const lines = text.slice(start + 1, end - 1).split('\n'), hint: string[] = [];
        let lineNum = line - lines.length + 1, tabOffset = 0;
        for (const value of lines) {
            const num = `${' '.repeat(lineOffset - String(lineNum).length)}${lineNum++}`;
            const untabbed = value.replace(/\t/g, '    ');
            tabOffset = untabbed.length - value.length;
            hint.push(`${num}:  ${untabbed}`);
        }
        hint.push(`${' '.repeat(index - lineStart + lineOffset + 1 + tabOffset)}^^^^^`);
        return hint.join('\n');
    }
    class SlashCommandParserError extends Error {
        text: string;
        index: number;
        constructor(message: string, text: string, index: number) {
            super(message);
            this.text = text;
            this.index = index;
        }
        get line(): number { return this.text.slice(0, this.index).replace(/[^\n]/g, '').length; }
        get column(): number { return this.text.slice(0, this.index).split('\n').pop()!.length; }
        get hint(): string { return slashErrorHint(this.text, this.index, this.line); }
    }
    class SlashCommandExecutionError extends Error {
        constructor(cause: unknown, message: string, public commandName: string, public start: number, public end: number, public commandText: string, public text: string) {
            super(message, { cause });
        }
        get index(): number { return this.start; }
        get line(): number { return this.text.slice(0, this.index).replace(/[^\n]/g, '').length; }
        get column(): number { return this.text.slice(0, this.index).split('\n').pop()!.length; }
        get hint(): string { return slashErrorHint(this.text, this.index, this.line); }
    }
    class SlashCommandClosureResult {
        interrupt = false;
        pipe: string | undefined = undefined;
        isBreak = false;
        isAborted = false;
        isQuietlyAborted = false;
        abortReason: string | undefined = undefined;
        isError = false;
        errorMessage: string | undefined = undefined;
    }
    class SlashCommandScopeVariableExistsError extends Error {}
    class SlashCommandScopeVariableNotFoundError extends Error {}
    class SlashCommandScope {
        constructor(parent?: unknown) {
            if (typeof host.createSlashScope !== 'function') return unsupported('SlashCommandScope (source browser Slash scope factory is not bound)');
            return Object.setPrototypeOf(host.createSlashScope(parent), new.target.prototype);
        }
    }
    class SlashCommandParser {
        static commands: Record<string, SlashCommand> = Object.create(null);
        get commands() { return SlashCommandParser.commands; }
        static addCommand(name: string, callback: any, aliases: string[] = [], helpString = '') { this.addCommandObject(SlashCommand.fromProps({ name, callback, aliases, helpString })); }
        static addCommandObject(command: SlashCommand) {
            for (const prefix of ['/', '#', ':', 'parser-flag', 'breakpoint']) {
                if ([command.name, ...(command.aliases ?? [])].some(name => name.toLowerCase().startsWith(prefix))) throw Error(`Illegal Name. Slash command name cannot begin with "${prefix}".`);
            }
            this.addCommandObjectUnsafe(command);
        }
        static addCommandObjectUnsafe(command: SlashCommand) {
            command.isExtension = true; command.isThirdParty = host.thirdParty; command.source = host.extensionName;
            for (const name of [command.name, ...command.aliases]) this.commands[name] = command;
        }
        parse() { return unsupported('SlashCommandParser.parse (STscript execution)'); }
    }
    class SlashCommandBrowser {
        cmdList: SlashCommand[] = [];
        dom: any; search: any; details: any; mo: any;
        itemMap: Record<string, any> = Object.create(null);
        private release?: () => void;
        renderInto(parent: any) {
            if (!w.document?.body || typeof w.MutationObserver !== 'function') return unsupported('SlashCommandBrowser (browser DOM lifecycle is not bound)');
            installHelpStyles();
            if (!this.dom) {
                const root = helpElement('div', 'slashCommandBrowser'); this.dom = root;
                const search = helpElement('div', 'search'), label = helpElement('label', 'searchLabel', 'Search: ');
                const input = helpElement('input', 'searchInput text_pole'); this.search = input;
                input.type = 'search'; input.placeholder = 'Search slash commands - use quotes to search "literal" instead of fuzzy';
                label.append(input); search.append(label); root.append(search);
                const container = helpElement('div', 'commandContainer'), list = helpElement('div', 'autoComplete');
                this.cmdList = Object.keys(SlashCommandParser.commands)
                    .filter(key => SlashCommandParser.commands[key].name === key)
                    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
                    .map(key => SlashCommandParser.commands[key]);
                for (const command of this.cmdList) {
                    const item = command.renderHelpItem(); this.itemMap[command.name] = item;
                    let details: any;
                    item.addEventListener('click', () => {
                        if (!details) {
                            details = helpElement('div', 'autoComplete-detailsWrap');
                            const inner = helpElement('div', 'autoComplete-details'); inner.append(command.renderHelpDetails()); details.append(inner);
                        }
                        if (this.details !== details) {
                            for (const selected of list.querySelectorAll('.selected')) selected.classList.remove('selected');
                            item.classList.add('selected'); this.details?.remove(); container.append(details); this.details = details;
                            const listRect = list.getBoundingClientRect(), itemRect = item.children[0].getBoundingClientRect();
                            details.style.setProperty('--targetOffset', String(itemRect.top - listRect.top));
                        } else {
                            item.classList.remove('selected'); details.remove(); this.details = null;
                        }
                    });
                    list.append(item);
                }
                input.addEventListener('input', () => {
                    this.details?.remove(); this.details = null;
                    let query = input.value.trim();
                    if (query.slice(-1) === '"' && !/(?:^|\s+)"/.test(query)) query = `"${query}`;
                    const fuzzy: RegExp[] = [], quoted: string[] = [];
                    const queryRegex = /(?:(?:^|\s+)([^\s"][^\s]*?)(?:\s+|$))|(?:(?:^|\s+)"(.*?)(?:"|$)(?:\s+|$))/;
                    while (query.length) {
                        const match = queryRegex.exec(query); if (!match) break;
                        if (match[1] !== undefined) fuzzy.push(new RegExp(`^(.*?)${match[1].split('').map(char => `(${char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`).join('(.*?)')}(.*?)$`, 'i'));
                        else if (match[2] !== undefined) quoted.push(match[2]);
                        query = query.slice(match.index + match[0].length);
                    }
                    for (const command of this.cmdList) {
                        // Native registrations may omit descriptions. Missing
                        // metadata is not a synthetic string or an execution request.
                        const targets = [command.name, ...command.aliases, command.helpString,
                            ...command.namedArgumentList.flatMap(arg => [arg.name, arg.description, ...arg.enumList.map(value => value.value), ...arg.typeList]),
                            ...command.unnamedArgumentList.flatMap(arg => [arg.description, ...arg.enumList.map(value => value.value), ...arg.typeList])]
                            .filter((target): target is string => typeof target === 'string');
                        const matched = !fuzzy.length && !quoted.length || targets.some(target => fuzzy.some(pattern => pattern.test(target)) || quoted.some(literal => target.includes(literal)));
                        this.itemMap[command.name].classList.toggle('isFiltered', !matched);
                    }
                });
                container.append(list); root.append(container);
            }
            // Reopening/reparenting must not duplicate global listeners or
            // retain an observer for a previous panel/chat host.
            this.release?.(); parent.append(this.dom);
            const boundHandler = this.handleKeyDown.bind(this);
            this.mo = new w.MutationObserver(() => { if (!this.dom.isConnected) this.release?.(); });
            this.release = () => { this.mo.disconnect(); w.removeEventListener('keydown', boundHandler); this.release = undefined; };
            this.mo.observe(w.document.body, { childList: true, subtree: true });
            w.addEventListener('keydown', boundHandler);
            return this.dom;
        }
        handleKeyDown(event: any) {
            if (!event.shiftKey && !event.altKey && event.ctrlKey && event.key.toLowerCase() === 'f') {
                if (!this.dom.closest('body') || this.dom.closest('.mes') && !this.dom.closest('.last_mes')) return;
                event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); this.search.focus();
            }
        }
    }
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'is-mobile', callback: () => String(ross.isMobile()), returns: ARGUMENT_TYPE.BOOLEAN,
    }));
    if (host.browserDataEnabled && host.getExtensionCatalog) {
        const fold = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const choices = () => host.getExtensionCatalog().names.map((name: string) => name.startsWith('third-party/')
            ? new SlashCommandEnumValue(name.slice(12), 'third party extension', enumTypes.enum)
            : new SlashCommandEnumValue(name, null, enumTypes.name));
        for (const exists of [true, false]) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: exists ? 'extension-exists' : 'extension-state', aliases: exists ? ['extension-installed'] : [],
            returns: exists ? 'Whether the extension exists and is installed.' : 'The state of the extension, whether it is enabled.',
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'Extension name', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, enumProvider: choices, forceEnum: !exists })],
            callback: async (_args: unknown, name: unknown) => {
                if (typeof name !== 'string') throw Error('Extension name must be a string. Closures or arrays are not allowed.');
                const catalog = host.getExtensionCatalog(), key = fold(name), thirdParty = 'third-party/' + key;
                const id = catalog.names.find((entry: string) => {
                    const candidate = fold(entry);
                    return candidate === key || candidate === thirdParty;
                });
                if (exists) return String(id !== undefined);
                if (id !== undefined) return String(catalog.enabled[id]);
                w.toastr.warning('Extension ' + name + ' does not exist.', undefined, { escapeHtml: true });
                return '';
            },
        }));
    }
    let closeGallery: (() => void) | undefined;
    if (host.browserDataEnabled && host.galleryRequest) {
        const document: Document = w.document;
        const list = async (args: any, current = false): Promise<string[]> => {
            const query: Record<string, string> = {};
            if (!current) for (const key of ['char', 'group']) {
                if (args[key] !== undefined) query[key] = args[key];
            }
            const signal = args._abortController?.signal;
            if (signal?.aborted) throw Error('Gallery command cancelled.');
            const paths = await host.galleryRequest('gallery.list', query);
            if (signal?.aborted) throw Error('Gallery command cancelled.');
            return paths;
        };
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'list-gallery', aliases: ['lg'], returns: ARGUMENT_TYPE.LIST,
            namedArgumentList: [new SlashCommandNamedArgument('char', 'character name', ARGUMENT_TYPE.STRING),
                new SlashCommandNamedArgument('group', 'group name', ARGUMENT_TYPE.STRING)],
            helpString: 'List images and videos in the current or specified character or group gallery.',
            callback: async (args: any) => JSON.stringify(await list(args)),
        }));
        const dismiss = () => closeGallery?.();
        host.eventSource.on(host.events.CHAT_CHANGED, dismiss);
        w.addEventListener('pagehide', dismiss);
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'show-gallery', aliases: ['sg'], helpString: 'Show the current gallery.',
            callback(args: any) {
                dismiss();
                const dialog = document.createElement('dialog');
                dialog.id = 'gallery';
                dialog.setAttribute('aria-label', 'Gallery');
                dialog.style.cssText = 'box-sizing:border-box;width:min(50rem,96vw);max-height:94vh;padding:12px;background:#202124;color:#f3f4f5;border:1px solid #696b70;border-radius:8px;color-scheme:dark';
                const toolbar = document.createElement('div');
                toolbar.id = 'dragGallery';
                toolbar.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:12px';
                const title = document.createElement('strong');
                title.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
                title.textContent = 'Gallery';
                const position = document.createElement('span');
                position.setAttribute('aria-live', 'polite');
                toolbar.append(title, position);
                const content = document.createElement('div');
                content.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:6px';
                content.textContent = 'Loading gallery…';
                dialog.append(toolbar, content);
                const button = (label: string, action: () => void) => {
                    const el = document.createElement('button');
                    el.type = 'button'; el.textContent = label; el.onclick = action;
                    el.style.cssText = 'min-height:34px;padding-inline:10px;cursor:pointer';
                    toolbar.append(el);
                    return el;
                };
                let paths: string[] = [], start = 0, expanded = false, revision = 0;
                const clear = () => {
                    revision++;
                    content.querySelectorAll('video').forEach(player => player.pause());
                    content.replaceChildren();
                };
                const close = () => {
                    if (closeGallery !== close) return;
                    closeGallery = undefined;
                    clear();
                    dialog.close(); dialog.remove();
                };
                closeGallery = close;
                dialog.onclose = close;
                const pageSize = 6;
                const back = button('All items', () => show(start - start % pageSize, false));
                const previous = button('Previous', () => show(start - (expanded ? 1 : pageSize), expanded));
                const next = button('Next', () => show(start + (expanded ? 1 : pageSize), expanded));
                const exit = button('Close', close);
                exit.className = 'dragClose';
                previous.disabled = next.disabled = true; back.hidden = true;
                const active = (id: number) => dialog.isConnected && closeGallery === close && revision === id;
                async function show(index: number, single: boolean) {
                    if (!active(revision) || index < 0 || index >= paths.length) return;
                    clear();
                    start = index; expanded = single;
                    const id = revision, end = Math.min(paths.length, start + (single ? 1 : pageSize));
                    back.hidden = !single; previous.disabled = !start; next.disabled = end === paths.length;
                    title.textContent = single ? paths[start].split('/').pop()! : 'Gallery';
                    position.textContent = (end === start + 1 ? String(end) : (start + 1) + '–' + end) + ' / ' + paths.length;
                    // Read one page serially. Never assign an account path to src or let a late page replace the active one.
                    for (let i = start; i < end; i++) {
                        const name = paths[i].split('/').pop()!;
                        const tile = document.createElement(single ? 'div' : 'button');
                        tile.style.cssText = 'min-width:0;background:#131416;color:inherit;padding:0;border:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
                        tile.textContent = name;
                        if (!single) {
                            tile.setAttribute('type', 'button'); tile.setAttribute('aria-label', name);
                            tile.style.cursor = 'zoom-in'; tile.onclick = () => show(i, true);
                        }
                        content.append(tile);
                        try {
                            const url = paths[i].split('/').map(encodeURIComponent).join('/');
                            const media = await host.galleryRequest('media.read', { url });
                            if (!active(id)) return;
                            const video = media.mimeType.startsWith('video/');
                            if (!video && !media.mimeType.startsWith('image/')) throw Error('Unsupported gallery media.');
                            const node = document.createElement(video ? 'video' : 'img');
                            if ('controls' in node) { node.controls = single; node.muted = !single; }
                            else node.alt = name;
                            node.style.cssText = 'display:block;width:100%;object-fit:contain;height:' + (single ? '64vh' : 'min(26vh,180px)');
                            node.onerror = () => { if (active(id)) tile.textContent = 'Preview unavailable: ' + name; };
                            node.src = media.dataUrl;
                            if (single) tile.replaceChildren(node); else tile.prepend(node);
                        } catch {
                            if (!active(id)) return;
                            tile.textContent = 'Preview unavailable: ' + name;
                        }
                    }
                }
                dialog.onkeydown = event => {
                    if (event.target instanceof w.HTMLVideoElement) return;
                    if (event.key === 'ArrowLeft') previous.click();
                    if (event.key === 'ArrowRight') next.click();
                };
                document.body.append(dialog); dialog.showModal();
                void list(args, true).then(items => {
                    if (!active(0)) return;
                    paths = items;
                    if (paths.length) return show(0, false);
                    content.textContent = 'No images or videos in this gallery.';
                }).catch(() => { if (closeGallery === close) content.textContent = 'Could not load this gallery.'; });
                return '';
            },
        }));
    }
    if (host.browserDataEnabled && host.getDataBank) {
        const sources = ['global', 'character', 'chat'];
        const sourceArgument = (fallback = '') => new SlashCommandNamedArgument('source', 'The source of the attachments.', ARGUMENT_TYPE.STRING, false, false, fallback, sources);
        const bank = (args: any, write = false) => {
            if (args?._abortController?.signal?.aborted) throw Error('Data Bank command cancelled. Inspect any uploaded files; do not replay.');
            return host.getDataBank(write);
        };
        const rows = (chats: any, source: string): { name: string; url: string }[] => sources.includes(source)
            ? chats.getDataBankAttachmentsForSource(source, true) : chats.getDataBankAttachments(true);
        const find = (attachments: ReturnType<typeof rows>, value: unknown) => {
            const needle = String(value).trim().toLowerCase();
            const match = (field: string) => String(field).trim().toLowerCase() === needle;
            return attachments.find(item => match(item.url)) ?? attachments.find(item => match(item.name));
        };
        const provider = (field: 'name' | 'url', fallback: string) => (executor: any) => {
            const source = executor.namedArgumentList.find((arg: any) => arg.name === 'source')?.value ?? fallback;
            if (host.isSlashClosure?.(source)) throw Error("Argument 'source' does not support closures");
            const chats = bank(executor);
            const enabled = new Set(chats.getDataBankAttachments(false).map((item: any) => item.url));
            return rows(chats, source).map(row => new SlashCommandEnumValue(row[field], enumIcons.getStateIcon(enabled.has(row.url)) + ' [' + source + '] ' + (field === 'name' ? row.url : row.name), enumTypes.enum, enumIcons.file));
        };
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'db', aliases: ['databank', 'data-bank'], helpString: 'Open the data bank',
            callback: (args: any) => {
                bank(args);
                w.document.getElementById('manageAttachments')?.click();
                return '';
            },
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'db-list', aliases: ['databank-list', 'data-bank-list'], returns: ARGUMENT_TYPE.LIST,
            helpString: 'List Data Bank attachments as a JSON array, including disabled attachments.',
            namedArgumentList: [sourceArgument(), new SlashCommandNamedArgument('field', 'The field to list by.', ARGUMENT_TYPE.STRING, false, false, 'url', ['name', 'url'])],
            callback: (args: any) => {
                const field = args?.field === 'name' ? 'name' : 'url';
                return JSON.stringify(rows(bank(args), args?.source).map(row => row[field]));
            },
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'db-get', aliases: ['databank-get', 'data-bank-get'], returns: ARGUMENT_TYPE.STRING,
            helpString: 'Get attachment text from the Data Bank by name or URL.', namedArgumentList: [sourceArgument()],
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'The name or URL of the attachment.', isRequired: true,
                enumProvider: provider('name', ''),
            })],
            callback: async (args: any, value: string) => {
                const chats = bank(args);
                if (!value) { w.toastr.warning('No attachment name or URL provided.'); return; }
                const row = find(rows(chats, args?.source), value);
                if (!row) { w.toastr.warning('Attachment not found.'); return; }
                const content = await chats.getFileAttachment(row.url);
                bank(args);
                return content;
            },
        }));
        const writeTarget = (source: string) => sources.includes(source) ? source : 'chat';
        const upload = async (args: any, value: string, name: string, target: string) => {
            const chats = bank(args, true);
            const file = new w.File([value], name, { type: 'text/plain' });
            const url = await chats.uploadFileAttachmentToServer(file, target, args?._abortController);
            bank(args, true);
            return url;
        };
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'db-add', aliases: ['databank-add', 'data-bank-add'], returns: ARGUMENT_TYPE.STRING,
            helpString: 'Add text to the Data Bank and return the attachment URL.',
            namedArgumentList: [sourceArgument('chat'), new SlashCommandNamedArgument('name', 'The name of the attachment.', ARGUMENT_TYPE.STRING)],
            unnamedArgumentList: [new SlashCommandArgument('The content of the file attachment.', ARGUMENT_TYPE.STRING, true)],
            callback: (args: any, value: string) => upload(args, value, args?.name || new Date().toLocaleString(), writeTarget(args?.source)),
        }));
        for (const action of ['enable', 'disable', 'delete', 'update']) {
            const unlink = action === 'delete' || action === 'update';
            const fallback = unlink ? 'chat' : '';
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name: 'db-' + action, aliases: ['databank-' + action, 'data-bank-' + action],
                helpString: action === 'update' ? 'Replace the attachment, preserving its name. Returns the new URL.' : 'Data Bank: ' + action + ' an attachment by name or URL.',
                ...(action === 'update' ? { returns: ARGUMENT_TYPE.STRING } : {}),
                namedArgumentList: [sourceArgument(fallback), ...(action === 'update' ? (['name', 'url'] as const).map(field => SlashCommandNamedArgument.fromProps({
                    name: field, description: 'Attachment ' + field, typeList: [ARGUMENT_TYPE.STRING], enumProvider: provider(field, fallback),
                })) : [])],
                unnamedArgumentList: [action === 'update' ? new SlashCommandArgument('The content of the file attachment.', ARGUMENT_TYPE.STRING, true)
                    : SlashCommandArgument.fromProps({ description: 'The name or URL of the attachment.', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, enumProvider: provider('name', fallback) })],
                callback: async (args: any, value: string) => {
                    const chats = bank(args, true);
                    const source = unlink ? writeTarget(args?.source) : args?.source;
                    const items = rows(chats, source);
                    const row = action === 'update' ? find(items, args?.url) ?? find(items, args?.name) : find(items, value);
                    if (!row) { w.toastr.warning('Attachment not found.'); return ''; }
                    const target = sources.includes(source) ? source : ['global', 'chat', 'character'].find(key => rows(chats, key).includes(row));
                    if (!target) throw Error('Data Bank selection changed. Reload before editing.');
                    await host.changeDataBank(unlink ? 'unlink' : action, target, row, args?._abortController);
                    bank(args, true);
                    return action === 'update' ? upload(args, value, row.name, target) : '';
                },
            }));
        }
    }
    // Registration is safe without browser dependencies; execution is not.
    const popupT = (text: TemplateStringsArray, ...values: unknown[]) => typeof host.i18n?.t === 'function'
        ? host.i18n.t(text, ...values) : text.reduce((result, part, index) => result + part + (values[index] ?? ''), '');
    const setMessageInput = (value: unknown, command: string) => {
        const document = w.document, input = document?.getElementById('send_textarea');
        if (w.parent !== w || document?.defaultView !== w || typeof w.HTMLTextAreaElement !== 'function'
            || !(input instanceof w.HTMLTextAreaElement) || typeof w.jQuery !== 'function' || typeof w.Event !== 'function') {
            return unsupported(`${command} (actual same-realm browser message input is not loaded)`);
        }
        w.jQuery(input).val(value || '')[0].dispatchEvent(new w.Event('input', { bubbles: true }));
    };
    const resolveVariable = (value: unknown, command: string): unknown => {
        if (typeof host.readVariables !== 'function') throw Error(`${command} requires authorized browser variable snapshots.`);
        // Source resolveVariable is called without an initial SlashCommandScope.
        // Its getters coerce numeric values before JSON.parse, including null -> 0.
        const name = typeof value === 'symbol' ? value : String(value);
        const local: unknown = host.readVariables('chat')[name];
        const variable: unknown = local !== undefined ? local : host.readVariables('global')[name];
        return variable === undefined ? value
            : ((typeof variable === 'string' && variable.trim() === '') || isNaN(Number(variable))) ? (variable || '') : Number(variable);
    };
    const assertTagCommandOwner = () => {
        if (host.browserDataEnabled !== true || typeof host.tags?.getTagsList !== 'function') return unsupported('tag commands (approved browser data is not bound)');
        // This facade is installed by script.ts only after source data approval;
        // even an empty lookup checks the owning root document and realm lifetime.
        host.tags.getTagsList(null);
    };
    const searchCharByName = (charName?: string, options?: { suppressLogging?: boolean }) => {
        assertTagCommandOwner();
        const { tagMap } = requireEnumSettings('tagsForChar');
        const context = entityEnumContext('tagsForChar', true);
        if (typeof host.findCharacter !== 'function') return unsupported('searchCharByName (source character lookup is not bound)');
        const { suppressLogging = false } = options === undefined ? {} : options;
        assertTagCommandOwner();
        // Like tag command arguments, direct names are literal, not macro input.
        const key = resolveTagEntityKey(context, charName ?? '', tagMap);
        assertTagCommandOwner();
        if (!key && !suppressLogging) {
            const warning = `Character ${charName} not found.`;
            assertTagCommandOwner();
            w.toastr?.warning(warning);
            assertTagCommandOwner();
        }
        return key || null;
    };
    const tagCommandEntity = (args: { name?: unknown } | null | undefined) => {
        assertTagCommandOwner();
        requireEnumSettings('tagsForChar');
        entityEnumContext('tagsForChar', true);
        if (typeof host.findCharacter !== 'function') return unsupported('tag commands (source character lookup is not bound)');
        const name = args?.name;
        assertTagCommandOwner();
        if (name !== undefined && typeof name !== 'string') throw Error('Tag command name must be a string.');
        // The source Slash executor has already expanded command arguments.
        // Expanding again here would reinterpret literal braces from macro output.
        const sourceName = name ?? '';
        return searchCharByName(sourceName);
    };
    for (const action of ['add', 'remove'] as const) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: `tag-${action}`, returns: 'true/false - Whether the tag assignment changed',
        namedArgumentList: [SlashCommandNamedArgument.fromProps({
            name: 'name', description: 'Character name - or unique character identifier (avatar key)',
            typeList: [ARGUMENT_TYPE.STRING], defaultValue: '{{char}}', enumProvider: commonEnumProviders.characters(),
        })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: 'tag name', typeList: [ARGUMENT_TYPE.STRING], isRequired: true,
            enumProvider: commonEnumProviders.tagsForChar(action === 'add' ? 'not-existing' : 'existing'),
        })],
        callback: (args: { name?: unknown } | null | undefined, tagName: unknown) => {
            assertTagCommandOwner();
            requireEnumSettings('tags');
            if (typeof host.mutateTag !== 'function') return unsupported('tag mutation (approved managed browser context is not bound)');
            const name = args?.name;
            assertTagCommandOwner();
            if (name !== undefined && typeof name !== 'string') throw Error('Tag command name must be a string.');
            if (typeof tagName !== 'string') throw Error('Tag name must be a string.');
            return host.mutateTag(action, name, tagName);
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'tag-import', returns: 'true if any tags were imported, false otherwise',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'name', description: 'Character name - or unique character identifier (avatar key)',
                typeList: [ARGUMENT_TYPE.STRING], defaultValue: '{{char}}', enumProvider: commonEnumProviders.characters() }),
            SlashCommandNamedArgument.fromProps({ name: 'mode', description: 'Import all, existing, none, or ask (default: saved preference)',
                typeList: [ARGUMENT_TYPE.STRING], enumList: ['all', 'existing', 'none', 'ask'].map(mode => new SlashCommandEnumValue(mode)) }),
        ],
        callback: async (args: { name?: unknown; mode?: unknown } | null | undefined) => {
            // Check the approved root before touching caller getters, even for invalid/cancelled input.
            assertTagCommandOwner();
            if (host.isTagImportActive?.() === false) return unsupported('tag import (managed browser realm retired)');
            if (typeof host.previewTagImport !== 'function' || typeof host.importTags !== 'function') return unsupported('tag import (approved managed browser context is not bound)');
            const name = args?.name, mode = args?.mode;
            assertTagCommandOwner();
            if (name !== undefined && typeof name !== 'string' || mode !== undefined && typeof mode !== 'string') throw Error('Tag import name and mode must be strings.');
            // Do not evaluate macros here: these are already source-parser-resolved literals.
            const preview: NativeTagImportPreview | null = await host.previewTagImport(name, mode);
            assertTagCommandOwner();
            if (!preview) return 'false';
            let decision: NativeTagImportDecision;
            if (preview.mode !== 'ask') {
                decision = { action: preview.mode, remember: false, selected: preview.candidates.flatMap((candidate, index) =>
                    preview.mode === 'none' || preview.mode === 'existing' && candidate.kind === 'new' ? [] : [index]) };
            } else {
                if (!preview.candidates.length) return 'false';
                const { popup } = host;
                if (typeof popup?.Popup !== 'function' || popup?.POPUP_TYPE?.TEXT === undefined || popup?.POPUP_RESULT?.AFFIRMATIVE !== 1
                    || typeof w.document?.createElement !== 'function') throw Error('/tag-import requires browser DOM and Popup.');
                const content = w.document.createElement('div');
                const heading = w.document.createElement('h3'); heading.textContent = `Import tags for ${preview.characterName}`; content.appendChild(heading);
                content.style.textAlign = 'left';
                const controls = new Map<number, HTMLInputElement>();
                for (const [kind, title] of [['existing', 'Existing tags'], ['new', 'New tags'], ['folder', 'Folder tags']] as const) {
                    if (!preview.candidates.some(candidate => candidate.kind === kind)) continue;
                    const group = w.document.createElement('fieldset'), legend = w.document.createElement('legend');
                    legend.textContent = title; group.appendChild(legend);
                    group.style.display = 'flex'; group.style.flexDirection = 'column'; group.style.gap = '0.5em'; group.style.marginBlock = '0.75em';
                    preview.candidates.forEach((candidate, index) => {
                        if (candidate.kind !== kind) return;
                        const label = w.document.createElement('label'), checkbox = w.document.createElement('input');
                        checkbox.type = 'checkbox'; checkbox.checked = true; checkbox.dataset.tagImportIndex = String(index);
                        const text = w.document.createElement('span'); text.textContent = candidate.name; text.style.overflowWrap = 'anywhere';
                        label.style.display = 'flex'; label.style.gap = '0.5em'; label.style.alignItems = 'baseline';
                        label.appendChild(checkbox); label.appendChild(text); group.appendChild(label); controls.set(index, checkbox);
                    });
                    content.appendChild(group);
                }
                const instance = new popup.Popup(content, popup.POPUP_TYPE.TEXT, '', {
                    wider: true, allowVerticalScrolling: true, okButton: 'Import', cancelButton: true,
                    customButtons: [{ result: 2, text: 'Import None' }, { result: 3, text: 'Import All' }, { result: 4, text: 'Import Existing' }],
                    customInputs: [{ id: 'import_remember_option', label: 'Remember my choice', defaultState: false,
                        tooltip: 'Remember the chosen import option. Change Tag Import Option in settings to ask again. Import keeps the Ask preference.' }],
                });
                const result = await instance.show();
                assertTagCommandOwner();
                const action = result === 1 ? 'selected' : result === 2 ? 'none' : result === 3 ? 'all' : result === 4 ? 'existing' : 'cancel';
                if (action === 'cancel') return 'false';
                decision = { action, remember: instance.inputResults?.get('import_remember_option') === true,
                    selected: preview.candidates.flatMap((candidate, index) => action === 'none' || action === 'existing' && candidate.kind === 'new'
                        || !controls.get(index)!.checked ? [] : [index]) };
            }
            assertTagCommandOwner();
            const result: string = await host.importTags(name, mode, preview.revision, decision);
            // A real write retires this source realm before continuation; never ACK/toast stale state.
            if (host.isTagImportActive?.() === false) return unsupported('tag import (managed browser realm retired after publication)');
            assertTagCommandOwner();
            if (decision.selected.length) {
                const imported = decision.selected.map(index => preview.candidates[index].name).join(', ');
                if (result === 'true') w.toastr?.success(`Imported tags: ${imported}`, 'Importing Tags', { escapeHtml: true });
                else w.toastr?.error(`Couldn't import tags: ${imported}`, 'Importing Tags', { escapeHtml: true });
            }
            return result;
        },
        helpString: '<div>Imports character card tags as SillyTavern tags for folder/filter use. Without a mode, uses your saved tag import preference.</div>',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'tag-exists',
        returns: 'true/false - Whether the given tag name is assigned to the character',
        callback: (args: { name?: unknown } | null | undefined, tagName: unknown) => {
            const key = tagCommandEntity(args);
            if (!key) return 'false';
            if (!tagName) { w.toastr?.warning('Tag name must be provided.'); return 'false'; }
            if (typeof tagName !== 'string') throw Error('Tag name must be a string.');
            const name = tagName;
            const tag = requireEnumSettings('tags').tags.find(tag => normalizeTagName(tag.name) === normalizeTagName(name));
            if (!tag) { w.toastr?.warning(`Tag ${name} not found.`); return 'false'; }
            return String(host.tags.getTagsList(key, false).some((assigned: { id: string }) => assigned.id === tag.id));
        },
        namedArgumentList: [SlashCommandNamedArgument.fromProps({
            name: 'name', description: 'Character name - or unique character identifier (avatar key)',
            typeList: [ARGUMENT_TYPE.STRING], defaultValue: '{{char}}', enumProvider: commonEnumProviders.characters(),
        })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: 'tag name', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, enumProvider: commonEnumProviders.tagsForChar('all'),
        })],
        helpString: `
        <div>
            Checks whether the given tag is assigned to the character. If no character is provided, it checks the current character (<code>{{char}}</code>).
        </div>
        <div>
            <strong>Example:</strong>
            <ul>
                <li>
                    <pre><code>/tag-exists name="Chloe" scenario</code></pre>
                    will return true if the character named Chloe has the tag "scenario".
                </li>
            </ul>
        </div>
    `,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'tag-list', returns: 'Comma-separated list of all assigned tags',
        callback: (args: { name?: unknown } | null | undefined) => {
            const key = tagCommandEntity(args);
            return key ? host.tags.getTagsList(key).map((tag: { name: string }) => tag.name).join(', ') : '';
        },
        namedArgumentList: [SlashCommandNamedArgument.fromProps({
            name: 'name', description: 'Character name - or unique character identifier (avatar key)',
            typeList: [ARGUMENT_TYPE.STRING], defaultValue: '{{char}}', enumProvider: commonEnumProviders.characters(),
        })],
        helpString: `
        <div>
            Lists all assigned tags of the character. If no character is provided, it uses the current character (<code>{{char}}</code>).
            <br />
            Note that there is no special handling for tags containing commas, they will be printed as-is.
        </div>
        <div>
            <strong>Example:</strong>
            <ul>
                <li>
                    <pre><code>/tag-list name="Chloe"</code></pre>
                    could return something like <code>OC, scenario, edited, funny</code>
                </li>
            </ul>
        </div>
    `,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'setinput',
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: popupT`Sets the user input to the specified text and passes it to the next command through the pipe.`,
        callback: (_args: unknown, value: unknown) => {
            setMessageInput(value, '/setinput');
            return value;
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'tokens', returns: popupT`number of tokens`,
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: popupT`Counts the number of tokens in the provided text.`,
        callback: async (args: { _abortController?: { signal: { aborted: boolean } } }, text: unknown) => {
            if (host.isSlashClosure?.(text) || Array.isArray(text)) throw Error('Unnamed argument cannot be a closure for command /tokens');
            const assertActive = () => {
                if (args._abortController?.signal.aborted) throw Error('/tokens execution cancelled.');
                if (host.browserDataEnabled !== true) return unsupported('/tokens (approved browser data access is not bound)');
            };
            assertActive();
            const count = await getTokenCountAsync(typeof text === 'string' ? text : '');
            assertActive();
            return String(count);
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'trimtokens', returns: popupT`trimmed text`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'limit', description: popupT`number of tokens to keep`, typeList: [ARGUMENT_TYPE.NUMBER], isRequired: true }),
            SlashCommandNamedArgument.fromProps({ name: 'direction', description: popupT`trim direction`, typeList: [ARGUMENT_TYPE.STRING], enumList: ['start', 'end'], isRequired: true }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: false })],
        helpString: popupT`Trims the start or end of text to the specified number of tokens.`,
        callback: async (args: { limit?: unknown; direction?: unknown; _abortController?: { signal: { aborted: boolean } } }, value: unknown) => {
            if (host.isSlashClosure?.(value) || Array.isArray(value)) throw Error('Unnamed argument cannot be a closure for command /trimtokens');
            if (host.isSlashClosure?.(args.limit) || Array.isArray(args.limit)
                || host.isSlashClosure?.(args.direction) || Array.isArray(args.direction)) {
                throw Error('/trimtokens requires scalar limit and direction arguments, not closures or arrays.');
            }
            const assertActive = () => {
                if (args._abortController?.signal.aborted) throw Error('/trimtokens execution cancelled.');
                if (host.browserDataEnabled !== true) return unsupported('/trimtokens (approved browser data access is not bound)');
            };
            assertActive();
            const text = typeof value === 'string' ? value : '';
            if (!text) return '';
            const limit = Number(resolveVariable(args.limit, '/trimtokens'));
            if (Number.isNaN(limit)) return text;
            if (limit <= 0) return '';
            const direction = args.direction || 'end';
            const trimmed = await host.request('tokens.trim', { text, limit: limit === Infinity ? 'Infinity' : limit, direction });
            assertActive();
            return trimmed;
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'clipboard-get', returns: popupT`clipboard text`,
        callback: async () => {
            if (!w.navigator?.clipboard) {
                w.toastr.warning(popupT`Clipboard API not available in this context.`);
                return '';
            }
            try { return await w.navigator.clipboard.readText(); }
            catch (error) {
                w.console.error('Error reading clipboard:', error);
                w.toastr.warning(popupT`Failed to read clipboard text. Have you granted the permission?`);
                return '';
            }
        },
        helpString: popupT`Retrieves the text from the OS clipboard. Only works in secure contexts (HTTPS or localhost). Browser may ask for permission.`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'clipboard-set',
        callback: async (_args: unknown, text: any) => { await host.utils.copyText(text.toString()); return ''; },
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text to copy to the clipboard`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true, acceptsMultiple: false })],
        helpString: popupT`Copies the provided text to the OS clipboard. Returns an empty string.`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'pick-icon',
        callback: async () => ((await host.utils.showFontAwesomePicker()) ?? false).toString(),
        returns: popupT`The chosen icon name or false if cancelled.`,
        helpString: popupT`Opens a popup with all the available Font Awesome icons and returns the selected icon's name.`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'stop', aliases: ['generate-stop'],
        callback: () => {
            if (typeof host.sourceGeneration?.stopGeneration !== 'function') return unsupported('/stop (approved browser source controller is not bound)');
            return String(host.sourceGeneration.stopGeneration());
        },
        returns: popupT`true/false, whether the generation was running and got stopped`,
        helpString: `<div>${popupT`Stops the generation and any streaming if it is currently running.`}</div><div>${popupT`This command can be executed via automations or QR scripts/buttons while generation blocks the chat input.`}</div>`,
    }));
    type SourceGenerationCommandArgs = { await?: unknown; _abortController?: { signal: { aborted: boolean }; addEventListener?(event: string, listener: () => void, options: { once: boolean }): void; removeEventListener?(event: string, listener: () => void): void } };
    const scheduleSourceGeneration = async (command: 'trigger' | 'continue' | 'regenerate' | 'impersonate', args: SourceGenerationCommandArgs, value: unknown) => {
            const source = host.sourceGeneration;
            if (!source?.assertActive || !source.isGenerating || !source.generate) return unsupported(`/${command} (approved browser source generation is not bound)`);
            const document = w.document, root = document?.documentElement;
            const controller = new w.AbortController();
            const abort = () => controller.abort(Error(`/${command} execution cancelled or its browser realm was retired.`));
            const assertActive = () => {
                if (controller.signal.aborted || args?._abortController?.signal.aborted) throw Error(`/${command} execution cancelled or its browser realm was retired.`);
                source.assertActive();
                if (w.parent !== w || w.document !== document || document?.defaultView !== w || document.documentElement !== root) throw Error(`/${command} browser document was replaced.`);
            };
            assertActive();
            const delay = (ms: number) => new Promise<void>((resolve, reject) => {
                const cancel = () => { w.clearTimeout(timer); controller.signal.removeEventListener('abort', cancel); reject(controller.signal.reason); };
                const timer = w.setTimeout(() => { controller.signal.removeEventListener('abort', cancel); resolve(); }, ms);
                controller.signal.addEventListener('abort', cancel, { once: true });
                if (controller.signal.aborted) cancel();
            });
            w.addEventListener('pagehide', abort, { once: true });
            w.addEventListener('freeze', abort, { once: true });
            args?._abortController?.addEventListener?.('abort', abort, { once: true });
            const run = async () => {
                try {
                    if (command !== 'continue') await delay(1);
                    const deadline = Date.now() + 10000;
                    do {
                        await delay(100);
                        assertActive();
                        if (!source.isGenerating()) break;
                        if (Date.now() >= deadline) {
                            w.console.warn('Timeout waiting for generation unlock');
                            w.toastr.warning(popupT`Cannot run /${command} command while the reply is being generated.`);
                            if (command === 'continue') throw Error('/continue timed out waiting for generation unlock.');
                            return;
                        }
                    } while (true);
                    if (command !== 'regenerate') setMessageInput('', `/${command}`);
                    assertActive();
                    if (command === 'trigger') {
                        const chid = host.getContext().groupId && value ? groupModule.findGroupMemberId(value) : undefined;
                        await delay(100);
                        assertActive();
                        await source.generate('normal', { force_chid: chid, signal: controller.signal });
                    } else if (command === 'regenerate') {
                        if (host.getContext().groupId) {
                            if (typeof source.regenerateGroup !== 'function') return unsupported('/regenerate (approved group regeneration is not bound)');
                            await source.regenerateGroup(controller.signal);
                        } else {
                            await delay(1);
                            assertActive();
                            await source.generate('regenerate', { signal: controller.signal });
                        }
                    } else if (command === 'impersonate') {
                        const prompt = typeof value === 'string' ? value.trim() : '';
                        await delay(1);
                        assertActive();
                        await source.generate('impersonate', { ...(prompt ? { quiet_prompt: prompt, quietToLoud: true } : {}), signal: controller.signal });
                    } else {
                        const prompt = typeof value === 'string' ? value.trim() : '';
                        await source.generate('continue', { ...(prompt ? { quiet_prompt: prompt, quietToLoud: true } : {}), signal: controller.signal });
                    }
                    assertActive();
                } finally {
                    w.removeEventListener('pagehide', abort);
                    w.removeEventListener('freeze', abort);
                    args?._abortController?.removeEventListener?.('abort', abort);
                }
            };
            const work = run();
            if (host.utils.isTrueBoolean(args?.await)) await work;
            else void work.catch((error: unknown) => w.console.error(`Error on /${command} generation`, error));
            return '';
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'trigger',
        namedArgumentList: [new SlashCommandNamedArgument('await', popupT`Whether to await for the triggered generation before continuing`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'false')],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`group member index (starts with 0) or name`, typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING], isRequired: false, enumProvider: commonEnumProviders.groupMembers() })],
        helpString: popupT`Triggers a message generation. In a group, targets the specified member. await=true waits for completion.`,
        callback: (args: any, value: unknown) => scheduleSourceGeneration('trigger', args, value),
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'continue', aliases: ['cont'],
        namedArgumentList: [new SlashCommandNamedArgument('await', popupT`Whether to await for the triggered generation before continuing`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'false')],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`optional continuation prompt`, typeList: [ARGUMENT_TYPE.STRING], isRequired: false })],
        helpString: popupT`Continues the last message. await=true waits for completion.`,
        callback: (args: any, value: unknown) => scheduleSourceGeneration('continue', args, value),
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'regenerate', aliases: ['regen'],
        namedArgumentList: [new SlashCommandNamedArgument('await', popupT`Whether to await for the triggered generation before continuing`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'false')],
        helpString: popupT`Regenerates the last message or group generation batch. await=true waits for completion.`,
        callback: (args: any) => scheduleSourceGeneration('regenerate', args, undefined),
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'impersonate', aliases: ['imp'],
        namedArgumentList: [new SlashCommandNamedArgument('await', popupT`Whether to await for the triggered generation before continuing`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'false')],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`optional impersonation prompt`, typeList: [ARGUMENT_TYPE.STRING], isRequired: false })],
        helpString: popupT`Generates a message as the user into the chat input. await=true waits for completion.`,
        callback: (args: SourceGenerationCommandArgs, value: unknown) => scheduleSourceGeneration('impersonate', args, value),
    }));
    type SourceGeneration = {
        generateQuietPrompt(params: Record<string, unknown>): Promise<string>;
        generateRaw(params: Record<string, unknown>): Promise<string>;
        deactivateSendButtons(): void | Promise<void>;
        activateSendButtons(): void | Promise<void>;
        addEphemeralStoppingString(value: unknown): void | Promise<void>;
        flushEphemeralStoppingStrings(): void | Promise<void>;
        findCharacter(name: string): Promise<{ name: string; index: number } | null>;
    };
    const sourceGenerationError = (command: string, err: unknown): string => {
        w.console.error(`Error on ${command} generation`, err);
        const failure = err !== null && typeof err === 'object' ? err : undefined;
        w.toastr.error(failure && 'message' in failure ? failure.message : String(err), popupT`API Error`, { preventDuplicates: true });
        const observation = failure && 'observation' in failure ? failure.observation : undefined;
        // Only an observed, drained terminal provider failure can continue the
        // pipe. Missing approval, cancellation and uncertain outcomes must stop it.
        if (!observation || typeof observation !== 'object' || !('status' in observation) || observation.status !== 'error'
            || ('drained' in observation && observation.drained === false) || (failure && 'code' in failure && failure.code === 'unknown')) throw err;
        return '';
    };
    const runSourceGeneration = async (command: string, lock: boolean, stop: unknown, generate: (source: SourceGeneration) => Promise<string>) => {
        const source: SourceGeneration | undefined = host.sourceGeneration;
        if (!source) return unsupported(`${command} (approved browser source generation is not bound)`);
        try {
            if (lock) await source.deactivateSendButtons();
            const value = resolveVariable(stop, command);
            if (typeof value === 'string' && value.length) {
                let stops: unknown;
                try { stops = JSON.parse(value); } catch { /* Source ignores malformed stop JSON. */ }
                if (Array.isArray(stops)) {
                    for (const stopString of stops) await source.addEphemeralStoppingString(stopString);
                }
            }
            return await generate(source);
        } catch (err: unknown) {
            return sourceGenerationError(command, err);
        } finally {
            try { if (lock) await source.activateSendButtons(); }
            finally { await source.flushEphemeralStoppingStrings(); }
        }
    };
    const generateCallback = async (args: Record<string, string> | null | undefined, value: unknown) => {
        setMessageInput('', '/gen');
        const lock = host.utils.isTrueBoolean(args?.lock);
        const trim = host.utils.isTrueBoolean(args?.trim?.toString());
        const quietToLoud = (args?.as || 'system') === 'char';
        const length = Number(resolveVariable(args?.length, '/gen') ?? 0) || 0;
        return runSourceGeneration('/gen', lock, args?.stop, async source => {
            const name = args?.name;
            const character = name ? await source.findCharacter(name) : null;
            return source.generateQuietPrompt({
                quietPrompt: value, quietToLoud, quietName: character?.name ?? name,
                responseLength: length, trimToSentence: trim, forceChId: character ? character.index : null,
            });
        });
    };
    const generateRawCallback = async (args: Record<string, string> | null | undefined, value: unknown) => {
        if (!value) {
            w.console.warn('WARN: No argument provided for /genraw command');
            return '';
        }
        setMessageInput('', '/genraw');
        const lock = host.utils.isTrueBoolean(args?.lock);
        const quietToLoud = (args?.as || 'system') === 'char';
        const systemPrompt = resolveVariable(args?.system, '/genraw') || '';
        const prefill = resolveVariable(args?.prefill, '/genraw') || '';
        const responseLength = Number(resolveVariable(args?.length, '/genraw') ?? 0) || 0;
        const trimNames = !host.utils.isFalseBoolean(args?.trim);
        return runSourceGeneration('/genraw', lock, args?.stop, source => source.generateRaw({
            prompt: value, instructOverride: host.utils.isFalseBoolean(args?.instruct), quietToLoud,
            systemPrompt, responseLength, trimNames, prefill,
        }));
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'gen', callback: generateCallback, returns: popupT`generated text`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'trim', description: popupT`Trim the output by the last sentence boundary`, typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', isRequired: false, enumProvider: commonEnumProviders.boolean('trueFalse') }),
            new SlashCommandNamedArgument('lock', popupT`lock user input during generation`, [ARGUMENT_TYPE.BOOLEAN], false, false, null, commonEnumProviders.boolean('onOff')()),
            SlashCommandNamedArgument.fromProps({ name: 'name', description: popupT`in-prompt character name for instruct mode (or unique character identifier (avatar key), which will be used as name)`, typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'System', enumProvider: () => [...commonEnumProviders.characters('character')(), new SlashCommandEnumValue('System', null, enumTypes.enum, enumIcons.assistant)] }),
            new SlashCommandNamedArgument('length', popupT`API response length in tokens`, [ARGUMENT_TYPE.NUMBER], false),
            SlashCommandNamedArgument.fromProps({ name: 'as', description: popupT`role of the output prompt`, typeList: [ARGUMENT_TYPE.STRING], enumList: [new SlashCommandEnumValue('system', null, enumTypes.enum, enumIcons.assistant), new SlashCommandEnumValue('char', null, enumTypes.enum, enumIcons.character)] }),
        ],
        unnamedArgumentList: [new SlashCommandArgument('prompt', [ARGUMENT_TYPE.STRING], true)],
        helpString: `<div>${popupT`Generates text using the provided prompt and passes it to the next command through the pipe, optionally locking user input while generating and allowing to configure the in-prompt name for instruct mode (default = "System").`}</div><div>${popupT`"as" argument controls the role of the output prompt: system (default) or char. If "length" argument is provided as a number in tokens, allows to temporarily override an API response length.`}</div>`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'genraw', callback: generateRawCallback, returns: popupT`generated text`,
        namedArgumentList: [
            new SlashCommandNamedArgument('lock', popupT`lock user input during generation`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'off', commonEnumProviders.boolean('onOff')()),
            new SlashCommandNamedArgument('instruct', popupT`use instruct mode`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'on', commonEnumProviders.boolean('onOff')()),
            new SlashCommandNamedArgument('stop', popupT`one-time custom stop strings`, [ARGUMENT_TYPE.LIST], false, false, '[]'),
            SlashCommandNamedArgument.fromProps({ name: 'as', description: popupT`role of the output prompt`, defaultValue: 'system', typeList: [ARGUMENT_TYPE.STRING], enumList: [new SlashCommandEnumValue('system', null, enumTypes.enum, enumIcons.assistant), new SlashCommandEnumValue('char', null, enumTypes.enum, enumIcons.character)] }),
            new SlashCommandNamedArgument('system', popupT`system prompt at the start`, [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.VARIABLE_NAME], false),
            new SlashCommandNamedArgument('prefill', popupT`prefill prompt at the end`, [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.VARIABLE_NAME], false),
            new SlashCommandNamedArgument('length', popupT`API response length in tokens`, [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.VARIABLE_NAME], false),
            new SlashCommandNamedArgument('trim', popupT`trim {{user}} and {{char}} prefixes from the output`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'on', commonEnumProviders.boolean('onOff')()),
        ],
        unnamedArgumentList: [new SlashCommandArgument('prompt', [ARGUMENT_TYPE.STRING], true)],
        helpString: `<div>${popupT`Generates text using the provided prompt and passes it to the next command through the pipe, optionally locking user input while generating. Does not include chat history or character card.`}</div><div>${popupT`Use instruct=off to skip instruct formatting, e.g. <pre><code>/genraw instruct=off Why is the sky blue?</code></pre>`}</div><div>${popupT`Use stop=... with a JSON-serialized array to add one-time custom stop strings, e.g. <pre><code>/genraw stop=["\\n"] Say hi</code></pre>`}</div><div>${popupT`"as" argument controls the role of the output prompt: system (default) or char. "system" argument adds an (optional) system prompt at the start.`}</div><div>${popupT`If "length" argument is provided as a number in tokens, allows to temporarily override an API response length.`}</div>`,
    }));
    const messageReturnModes = ['pipe', 'object', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text', 'console', 'none'];
    const validateMessageReturn = (command: string, type: string) => {
        if (!messageReturnModes.includes(type)) throw Error(`Unknown return type: ${type}`);
        if (type !== 'chat-html' && type !== 'chat-text') return;
        if (host.liveChatEnabled !== true || typeof host.sendSystemMessage !== 'function') return unsupported(`/${command} chat returns require live chat approval`);
        requireReturnFormatter(command, type === 'chat-html');
    };
    const requireReturnFormatter = (name: string, html: boolean) => {
        if (html && (typeof w.showdown?.Converter !== 'function' || typeof w.DOMPurify?.sanitize !== 'function')) throw Error(`/${name} HTML returns require browser Showdown and DOMPurify.`);
        if (!html && typeof host.utils?.escapeHtml !== 'function') throw Error(`/${name} text returns require the browser HTML escaper.`);
    };
    const publishMessage = async <T>(command: string, args: Record<string, any>, publish: (signal: AbortSignal) => Promise<T>) => {
        const controller = new w.AbortController();
        const abort = () => controller.abort(Error(`/${command} execution cancelled. Inspect saved state; do not replay it.`));
        const slashAbort = args._abortController;
        if (slashAbort?.signal?.aborted) abort();
        slashAbort?.addEventListener?.('abort', abort);
        try {
            if (controller.signal.aborted) throw controller.signal.reason;
            const saved = await publish(controller.signal);
            if (controller.signal.aborted) throw controller.signal.reason;
            return saved;
        } finally { slashAbort?.removeEventListener?.('abort', abort); }
    };
    let asking = false;
    if (host.browserDataEnabled === true) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ask', returns: 'Saved character reply',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'name', isRequired: true, enumProvider: commonEnumProviders.characters('character') }),
            SlashCommandNamedArgument.fromProps({ name: 'return', defaultValue: 'pipe', forceEnum: true, enumList: messageReturnModes }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING] })],
        async callback(args: Record<string, any>, value: unknown) {
            const source = host.sourceGeneration, context = host.getContext(), mode = args.return ?? 'pipe';
            source.assertActive();
            if (asking || source.isGenerating()) throw Error('Wait for the active generation before using /ask.');
            setMessageInput('', '/ask');
            if (context.groupId) { w.toastr.warning('Cannot run /ask command in a group chat!'); return ''; }
            if (!args.name) { w.toastr.warning('You must specify a name of the character to ask.'); return ''; }
            if (typeof args.name !== 'string') throw Error('/ask requires a character name or avatar key.');
            const target = host.findCharacter(args.name);
            if (!target) { w.toastr.error('Character not found.'); return ''; }
            if (context.characterId === undefined || !context.chatId) throw Error('/ask requires a selected character chat.');
            const card = context.characters[target.index];
            source.assertAsk();
            validateMessageReturn('ask', mode);
            asking = true;
            try {
                const reply = await publishMessage<{ name: string; mes: string } | undefined>('ask', args, async signal => {
                    if (value) {
                        await host.sendManualMessage('user', String(value), { ask: 'true' }, signal);
                        if (signal.aborted) throw signal.reason;
                        source.assertAsk();
                    }
                    w.toastr.info('Asking ' + card.name + ' something...');
                    return source.ask(target.index, card.avatar, signal);
                });
                if (!reply) return '';
                if (reply.name !== card.name) throw Error('Unexpected saved /ask speaker. Inspect the transcript; do not replay.');
                return returnListValue(args, 'ask', mode, reply, reply.mes);
            } finally { asking = false; }
        },
    }));
    const sendNarratorMessage = async (args: Record<string, any>, value: unknown) => {
        if (typeof host.sendNarratorMessage !== 'function') return unsupported('/sys narrator publication (approved browser message boundary is not bound)');
        const returnMode = args.return ?? 'none';
        validateMessageReturn('sys', returnMode);
        const saved = await publishMessage<{ mes: string }>('sys', args, signal => host.sendNarratorMessage(String(value ?? ''), {
            ...(args.name === undefined ? {} : { name: args.name }),
            ...(args.at === undefined ? {} : { at: args.at }),
            ...(args.compact === undefined ? {} : { compact: args.compact }),
        }, signal));
        return await returnListValue(args, 'sys', returnMode, saved, saved.mes);
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'sys', aliases: ['nar'], rawQuotes: true, callback: sendNarratorMessage,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'compact', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: commonEnumProviders.boolean('trueFalse') }),
            SlashCommandNamedArgument.fromProps({ name: 'at', typeList: [ARGUMENT_TYPE.NUMBER], enumProvider: commonEnumProviders.messages({ allowIdAfter: true }) }),
            SlashCommandNamedArgument.fromProps({ name: 'name', typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'return', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'none', forceEnum: true, enumList: messageReturnModes }),
            SlashCommandNamedArgument.fromProps({ name: 'raw', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true', enumProvider: commonEnumProviders.boolean('trueFalse') }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: popupT`Sends a message as a system narrator.`,
    }));
    const sendCommentMessage = async (args: Record<string, any>, value: unknown) => {
        if (typeof host.sendCommentMessage !== 'function') return unsupported('/comment publication (approved browser message boundary is not bound)');
        const returnMode = args.return ?? 'none';
        validateMessageReturn('comment', returnMode);
        const saved = await publishMessage<{ mes: string }>('comment', args, signal => host.sendCommentMessage(String(value ?? ''), {
            ...(args.at === undefined ? {} : { at: args.at }),
            ...(args.compact === undefined ? {} : { compact: args.compact }),
        }, signal));
        return await returnListValue(args, 'comment', returnMode, saved, saved.mes);
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'comment', rawQuotes: true, callback: sendCommentMessage,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'compact', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: commonEnumProviders.boolean('trueFalse') }),
            SlashCommandNamedArgument.fromProps({ name: 'at', typeList: [ARGUMENT_TYPE.NUMBER], enumProvider: commonEnumProviders.messages({ allowIdAfter: true }) }),
            SlashCommandNamedArgument.fromProps({ name: 'return', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'none', forceEnum: true, enumList: messageReturnModes }),
            SlashCommandNamedArgument.fromProps({ name: 'raw', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true', enumProvider: commonEnumProviders.boolean('trueFalse') }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: popupT`Adds a saved note/comment message that is not part of the chat conversation.`,
    }));
    let warnedNamelessSender = false;
    const manualMessage = (command: 'send' | 'sendas') => async (args: Record<string, any>, value: unknown) => {
        if (typeof host.sendManualMessage !== 'function') return unsupported(`/${command} (approved browser message boundary is not bound)`);
        const assistant = command === 'sendas', mode = args.return ?? 'none';
        validateMessageReturn(command, mode);
        const saved = await publishMessage<{ mes: string } | null>(command, args, signal => {
            if (assistant && !args.name?.trim() && !warnedNamelessSender) {
                warnedNamelessSender = true;
                w.toastr.warning(popupT`To avoid confusion, please use /sendas name="Character Name"`, popupT`Name defaulted to {{char}}`, { timeOut: 10000 });
            }
            return host.sendManualMessage(assistant ? 'assistant' : 'user', String(value ?? ''), {
                ...(args.name === undefined ? {} : { name: args.name }),
                ...(assistant && args.avatar !== undefined ? { avatar: args.avatar } : {}),
                ...(args.at === undefined ? {} : { at: args.at }),
                ...(args.compact === undefined ? {} : { compact: args.compact }),
            }, signal);
        });
        return saved === null ? '' : returnListValue(args, command, mode, saved, saved.mes);
    };
    const sendMessageAs = manualMessage('sendas');
    for (const name of ['send', 'sendas'] as const) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name, rawQuotes: true, callback: name === 'sendas' ? sendMessageAs : manualMessage('send'),
        namedArgumentList: [
            ...(name === 'sendas' ? [
                SlashCommandNamedArgument.fromProps({ name: 'name', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, enumProvider: commonEnumProviders.characters('character') }),
                SlashCommandNamedArgument.fromProps({ name: 'avatar', typeList: [ARGUMENT_TYPE.STRING], enumProvider: commonEnumProviders.characters('character') }),
            ] : [SlashCommandNamedArgument.fromProps({ name: 'name', typeList: [ARGUMENT_TYPE.STRING], defaultValue: '{{user}}', enumProvider: commonEnumProviders.personas({ allowPersonaKey: true }) })]),
            SlashCommandNamedArgument.fromProps({ name: 'compact', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }),
            SlashCommandNamedArgument.fromProps({ name: 'at', typeList: [ARGUMENT_TYPE.NUMBER], enumProvider: commonEnumProviders.messages({ allowIdAfter: true }) }),
            SlashCommandNamedArgument.fromProps({ name: 'return', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'none', forceEnum: true, enumList: messageReturnModes }),
            SlashCommandNamedArgument.fromProps({ name: 'raw', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true', enumProvider: commonEnumProviders.boolean('trueFalse') }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: name === 'send' ? popupT`Sends a user message without generating a reply.` : popupT`Sends a message as a character.`,
    }));
    if (host.browserDataEnabled === true && host.forceSave) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'forcesave', helpString: popupT`Forces a save of the current chat and settings`,
        callback: async (args: Record<string, any>) => {
            await publishMessage('forcesave', args, signal => host.forceSave(signal));
            w.toastr.success(popupT`Chat and settings saved.`);
            return '';
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'chat-reload', callback: async (args: Record<string, any>) => {
            if (typeof host.reloadSlashChat !== 'function') return unsupported('/chat-reload (approved browser chat is not bound)');
            await publishMessage('chat-reload', args, signal => host.reloadSlashChat(signal));
            return '';
        },
        helpString: popupT`Reloads the current chat.`,
    }));
    for (const [name, alias, mode, helpString] of [
        ['single', 'story', 2, popupT`Sets the message style to single document mode without names or avatars visible.`],
        ['bubble', 'bubbles', 1, popupT`Sets the message style to bubble chat mode.`],
        ['flat', 'default', 0, popupT`Sets the message style to flat chat mode.`],
    ] as const) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name, aliases: [alias], helpString,
        callback: async (args: Record<string, any>) => {
            if (typeof host.setChatDisplay !== 'function') return unsupported(`/${name} (approved browser display is not bound)`);
            await publishMessage(name, args, signal => host.setChatDisplay(mode, signal));
            return '';
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'reroll-pick', callback: (args: Record<string, any>, value: unknown) => {
            if (typeof host.rerollPick !== 'function') return unsupported('/reroll-pick (approved browser pick seed boundary is not bound)');
            return publishMessage('reroll-pick', args, signal => host.rerollPick(String(value ?? ''), signal));
        },
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`optional seed; otherwise increment the current seed`, typeList: [ARGUMENT_TYPE.NUMBER] })],
        helpString: popupT`Changes the seed for future pick macros in this chat.`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'sysname', callback: async (args: Record<string, any>, value: unknown) => {
            if (typeof host.setNarratorName !== 'function') return unsupported('/sysname (approved browser narrator-name boundary is not bound)');
            const name = String(value ?? '');
            await publishMessage('sysname', args, signal => host.setNarratorName(name, signal));
            w.toastr.info(popupT`System narrator name set to ${name || 'System'}`);
            return '';
        },
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`future narrator display name; empty resets System`, typeList: [ARGUMENT_TYPE.STRING] })],
        helpString: popupT`Sets the name used by future system narrator messages.`,
    }));
    const generateSystemMessage = async (args: Record<string, any>, prompt: unknown) => {
        const source = host.sourceGeneration;
        if (!source || typeof source.assertActive !== 'function' || typeof host.sendNarratorMessage !== 'function' || typeof host.getSlashRegexedString !== 'function') return unsupported('/sysgen (approved browser narrator generation is not bound)');
        const returnMode = args.return ?? 'none';
        validateMessageReturn('sysgen', returnMode);
        const document = w.document, root = document.documentElement;
        const controller = new w.AbortController();
        const assertActive = () => {
            source.assertActive();
            if (controller.signal.aborted || args._abortController?.signal.aborted || w.document !== document || document.defaultView !== w || document.documentElement !== root || w.parent !== w) throw Error('/sysgen execution cancelled or its browser realm was retired.');
        };
        const cancel = () => controller.abort('/sysgen execution cancelled or its browser realm was retired.');
        w.addEventListener('pagehide', cancel); w.addEventListener('freeze', cancel);
        args._abortController?.addEventListener('abort', cancel);
        let toast: unknown;
        try {
            assertActive();
            setMessageInput('', '/sysgen');
            if (!prompt) {
                w.console.warn('WARN: No prompt provided for /sysgen command');
                w.toastr.warning(popupT`You must provide a prompt for the system message`);
                return '';
            }
            toast = w.toastr.info(popupT`Please wait`, popupT`Generating...`);
            const message = await source.generateQuietPrompt({ quietPrompt: prompt, trimToSentence: host.utils.isTrueBoolean(args?.trim?.toString()) }, controller.signal);
            assertActive();
            w.toastr.clear(toast); toast = undefined;
            const text = host.getSlashRegexedString(message);
            assertActive();
            // Regex macros are flushed before the distinct durable narrator admission.
            // The publication bridge owns rendering and retires non-live callers.
            const saved = await host.sendNarratorMessage(text, { name: args.name, at: args.at, compact: args.compact }, controller.signal);
            assertActive();
            return await returnListValue(args, 'sysgen', returnMode, saved, saved.mes);
        } finally {
            if (toast !== undefined) w.toastr.clear(toast);
            w.removeEventListener('pagehide', cancel); w.removeEventListener('freeze', cancel);
            args._abortController?.removeEventListener('abort', cancel);
        }
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'sysgen', callback: generateSystemMessage,
        namedArgumentList: [
            ...['trim', 'compact'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: commonEnumProviders.boolean('trueFalse') })),
            SlashCommandNamedArgument.fromProps({ name: 'at', typeList: [ARGUMENT_TYPE.NUMBER], enumProvider: commonEnumProviders.messages({ allowIdAfter: true }) }),
            SlashCommandNamedArgument.fromProps({ name: 'name', typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'return', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'none', forceEnum: true,
                enumList: messageReturnModes }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`prompt`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: popupT`Generates a system message using a specified prompt.`,
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'reasoning-get', aliases: ['get-reasoning'], returns: ARGUMENT_TYPE.STRING,
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: ARGUMENT_TYPE.NUMBER, enumProvider: commonEnumProviders.messages() })],
        callback: (_args: any, value: any) => {
            const chat = host.getContext().chat;
            const messageId = !isNaN(parseInt(value.toString())) ? parseInt(value.toString()) : chat.length - 1;
            return String(chat[messageId]?.extra?.reasoning ?? '');
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'reasoning-set', aliases: ['set-reasoning'], returns: ARGUMENT_TYPE.STRING,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'at', typeList: ARGUMENT_TYPE.NUMBER, enumProvider: commonEnumProviders.messages() }),
            SlashCommandNamedArgument.fromProps({ name: 'collapse', typeList: ARGUMENT_TYPE.BOOLEAN }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: ARGUMENT_TYPE.STRING })],
        callback: async (args: { at?: string | number | null; collapse?: unknown; _abortController?: { signal: AbortSignal } }, value: unknown) => {
            const chat = host.getContext?.()?.chat;
            if (!Array.isArray(chat)) return unsupported('reasoning-set (approved managed browser chat is not bound)');
            const at = Number(args.at);
            const messageId = !isNaN(at) ? at : chat.length - 1;
            if (!chat[messageId]) return '';
            if (typeof host.mutateReasoning !== 'function') return unsupported('reasoning-set (managed reasoning mutation is not bound)');
            const text = String(value ?? '');
            const collapse = String(args.collapse);
            const onSaved = host.liveChatEnabled ? host.prepareSlashReasoning(messageId, text,
                host.utils.isTrueBoolean(collapse) ? true : host.utils.isFalseBoolean(collapse) ? false : undefined) : undefined;
            return host.mutateReasoning({ action: 'set', at: messageId, value: text }, onSaved, args._abortController?.signal);
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'reasoning-parse', aliases: ['parse-reasoning'], returns: ARGUMENT_TYPE.STRING,
        namedArgumentList: [
            ...['regex', 'strict'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: ARGUMENT_TYPE.BOOLEAN, defaultValue: 'true' })),
            SlashCommandNamedArgument.fromProps({ name: 'return', typeList: ARGUMENT_TYPE.STRING, defaultValue: 'reasoning', enumList: ['reasoning', 'content'] }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: ARGUMENT_TYPE.STRING })],
        callback: (args: any, value: any) => {
            if (!value || typeof value !== 'string') return '';
            const template = readReasoningSetting('reasoning');
            if (!template.prefix || !template.suffix) {
                w.toastr.warning(popupT`Both prefix and suffix must be set in the Reasoning Formatting settings.`, popupT`Reasoning Parse`);
                return value;
            }
            if (typeof args.return !== 'string' || !['reasoning', 'content'].includes(args.return)) {
                w.toastr.warning(popupT`Invalid return type '${String(args.return)}', defaulting to 'reasoning'.`, popupT`Reasoning Parse`);
            }
            const returnContent = args.return === 'content';
            const parsed = reasoning.parseReasoningFromString(value, { strict: !host.utils.isFalseBoolean(String(args.strict ?? '')) });
            if (!parsed) return returnContent ? value : '';
            if (returnContent) return parsed.content;
            return !host.utils.isFalseBoolean(String(args.regex ?? '')) ? host.getReasoningRegexedString(parsed.reasoning) : parsed.reasoning;
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'reasoning-format', aliases: ['format-reasoning'], returns: ARGUMENT_TYPE.STRING,
        namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'reasoning', typeList: ARGUMENT_TYPE.STRING, isRequired: true })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: ARGUMENT_TYPE.STRING })],
        callback: (args: { reasoning?: unknown } | null | undefined, value: unknown) => {
            const thought = String(args?.reasoning ?? '');
            const content = String(value ?? '');
            const template = readReasoningSetting('reasoning');
            if (!template.prefix || !template.suffix) {
                w.toastr.warning(popupT`Both prefix and suffix must be set in the Reasoning Formatting settings.`, popupT`Reasoning Format`);
                return '';
            }
            if (!thought) {
                w.toastr.warning(popupT`Reasoning argument is required.`, popupT`Reasoning Format`);
                return '';
            }
            return reasoning.formatReasoning(thought, content).formatted;
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'reasoning-template', aliases: ['reasoning-formatting', 'reasoning-preset'], returns: ARGUMENT_TYPE.STRING,
        namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'quiet', typeList: ARGUMENT_TYPE.BOOLEAN, defaultValue: 'false' })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: ARGUMENT_TYPE.STRING,
            enumProvider: () => {
                if (!reasoningSettings?.templates) return unsupported('reasoning_templates (template catalog is not bound)');
                return reasoningSettings.templates.map(name => new SlashCommandEnumValue(name, null, enumTypes.enum, enumIcons.preset));
            } })],
        callback: (args: { quiet?: unknown } | null | undefined, name: unknown) => {
            if (!name) return readReasoningSetting('reasoning').name ?? '';
            if (typeof host.mutateReasoning !== 'function') return unsupported('reasoning-template selection (managed reasoning mutation is not bound)');
            return host.mutateReasoning({ action: 'template', name: String(name) }).then((selected: string) => {
                if (!selected && !host.utils.isTrueBoolean(args?.quiet)) w.toastr.warning(`Reasoning template "${name}" not found`);
                // A saved selection retires this realm; no source settings, success
                // toast or template UI may render newly unapproved HTML here.
                return selected;
            });
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'tokenizer', returns: popupT`current tokenizer`,
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`tokenizer name`, typeList: [ARGUMENT_TYPE.STRING],
            enumList: ['best_match', 'none', 'gpt2', 'llama', 'llama3', 'gemma', 'jamba', 'qwen2', 'command_r', 'command_a', 'nerd', 'nerd2', 'mistral', 'nemo', 'yi', 'claude', 'deepseek', 'api_current'],
        })],
        callback: async (args: { _abortController?: { signal: { aborted: boolean } } } | null | undefined, name: unknown) => {
            if (typeof host.mutateTokenizer !== 'function' || host.isTokenizerActive?.() !== true) return unsupported('tokenizer selection (approved managed browser context is not bound)');
            if (args?._abortController?.signal.aborted) throw Error('/tokenizer execution cancelled.');
            if (name !== undefined && name !== null && typeof name !== 'string') throw new TypeError('/tokenizer name must be a string.');
            // Source Fuse matching and current-id lookup belong to the trusted parent.
            // Never mirror the selection into source settings or render unapproved UI.
            const selected = await host.mutateTokenizer(name ?? '', args?._abortController);
            if (args?._abortController?.signal.aborted) throw Error('/tokenizer execution cancelled.');
            if (name && !selected) w.toastr.warning(popupT`Tokenizer "${name}" not found`);
            return selected;
        },
    }));
    const groupMemberActions = [
        { name: 'member-enable', aliases: ['enable', 'enablemember', 'memberenable'], action: 'enable' },
        { name: 'member-disable', aliases: ['disable', 'disablemember', 'memberdisable'], action: 'disable' },
        { name: 'member-up', aliases: ['upmember', 'memberup'], action: 'up' },
        { name: 'member-down', aliases: ['downmember', 'memberdown'], action: 'down' },
        { name: 'member-add', aliases: ['addmember', 'memberadd'], action: 'add' },
        { name: 'member-remove', aliases: ['removemember', 'memberremove'], action: 'remove' },
    ] as const;
    for (const { name, aliases, action } of groupMemberActions) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name, aliases, returns: ARGUMENT_TYPE.STRING,
        unnamedArgumentList: [SlashCommandArgument.fromProps(action === 'add' ? {
            description: 'Character name - or unique character identifier (avatar key)', typeList: [ARGUMENT_TYPE.STRING], isRequired: true,
            enumProvider: () => host.getContext?.()?.groupId ? commonEnumProviders.characters('character')() : [],
        } : {
            description: action === 'remove' ? 'member index (starts with 0) or name' : 'Group member index or name',
            typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING], isRequired: true,
            ...(action === 'remove' ? { enumProvider: commonEnumProviders.groupMembers() } : {}),
        })],
        callback: (_args: unknown, member: unknown) => {
            if (typeof host.mutateGroupMember !== 'function') return unsupported(`/${name} (managed group mutation is not bound)`);
            return host.mutateGroupMember(action, String(member ?? ''));
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'member-peek', aliases: ['peek', 'memberpeek', 'peekmember'], returns: ARGUMENT_TYPE.STRING,
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: popupT`member index (starts with 0) or name`,
            typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING], isRequired: true,
            enumProvider: commonEnumProviders.groupMembers(),
        })],
        helpString: 'Shows a group member character card without switching chats.',
        callback: (_args: unknown, member: unknown) => {
            if (typeof host.peekGroupMember !== 'function') return unsupported('/member-peek (approved managed browser definition view is not bound)');
            return host.peekGroupMember(String(member ?? ''));
        },
    }));
    const navigationDocument: Document | undefined = typeof w.document?.getElementById === 'function' ? w.document : undefined;
    let navigationRetired = false;
    if (navigationDocument?.defaultView === w && typeof w.addEventListener === 'function') {
        const retireNavigation = () => { navigationRetired = true; };
        w.addEventListener('pagehide', retireNavigation, { once: true });
        w.addEventListener('freeze', retireNavigation, { once: true });
    }
    const topBar = navigationDocument?.getElementById('top-bar');
    const settingsHolder = navigationDocument?.getElementById('top-settings-holder');
    const panelControl = navigationDocument?.getElementById('option_settings');
    const panelChat = navigationDocument?.getElementById('chat');
    if (navigationDocument && topBar && settingsHolder && panelControl && panelChat) {
        const ownsPanels = () => !navigationRetired && w.document === navigationDocument && navigationDocument.defaultView === w && w.parent === w
            && navigationDocument.getElementById('top-bar') === topBar && navigationDocument.getElementById('top-settings-holder') === settingsHolder
            && navigationDocument.getElementById('option_settings') === panelControl && navigationDocument.getElementById('chat') === panelChat;
        panelControl.addEventListener('click', () => {
            if (!ownsPanels()) return;
            const show = topBar.style.display === 'none';
            topBar.style.display = settingsHolder.style.display = show ? '' : 'none';
            panelChat.style.borderRadius = show ? '' : '10px';
            panelChat.style.backgroundColor = '';
            panelControl.hidden = show;
            panelControl.setAttribute('aria-expanded', String(show));
        });
        if (host.browserDataEnabled && host.renderPromptManager) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'pm-render', helpString: 'Redraw the read-only Prompt Manager, optionally preparing a dry run first.',
            namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'refresh', description: 'Perform a dry run before rendering',
                typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true', enumList: commonEnumProviders.boolean('trueFalse')() })],
            callback(args: Record<string, any>) {
                if (!ownsPanels() || args?._abortController?.signal.aborted) throw Error('/pm-render requires the active source browser panels.');
                host.renderPromptManager(!host.utils.isFalseBoolean(args?.refresh?.toString()));
                return '';
            },
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'panels', aliases: ['togglepanels'], helpString: 'Toggle UI panels on/off',
            callback(args: Record<string, any>) {
                if (!ownsPanels() || args?._abortController?.signal.aborted) throw Error('/panels requires the active source browser panels.');
                panelControl.click();
                return '';
            },
        }));
    }
    const sourceNavigation = (name: string, args?: Record<string, any>) => {
        const document = navigationDocument;
        const snapshot = host.getChatSnapshot?.();
        const chat = document?.getElementById('chat');
        const assertActive = () => {
            if (navigationRetired || !document || w.document !== document || document.defaultView !== w || w.parent !== w
                || !(chat instanceof w.HTMLElement) || document.getElementById('chat') !== chat
                || !snapshot?.bound || !Array.isArray(snapshot.chat) || host.getChatSnapshot?.().chat !== snapshot.chat
                || args?._abortController?.signal.aborted) throw Error(`/${name} requires the same active source browser conversation.`);
        };
        assertActive();
        return { document: document!, chat: chat!, snapshot, assertActive };
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'chat-render',
        helpString: 'Renders a specified number of messages into the chat window. Displays all messages if no argument is provided.',
        namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'scroll', description: 'scroll to the top after rendering',
            typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumList: commonEnumProviders.boolean('trueFalse')() })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'number of messages', typeList: [ARGUMENT_TYPE.NUMBER] })],
        callback: async (args: Record<string, any>, number: unknown) => {
            const { chat, assertActive } = sourceNavigation('chat-render', args);
            if (typeof host.sourceChat?.showMoreMessages !== 'function') return unsupported('/chat-render (source history loading is not bound)');
            await host.sourceChat.showMoreMessages(number && !isNaN(Number(number)) ? Number(number) : Number.MAX_SAFE_INTEGER);
            assertActive();
            if (host.utils.isTrueBoolean(String(args?.scroll ?? ''))) w.jQuery(chat).scrollTop(0);
            return '';
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'chat-jump', aliases: ['chat-scrollto', 'floor-teleport'],
        unnamedArgumentList: [SlashCommandArgument.fromProps({
            description: 'The message index (0-based) to scroll to.', typeList: [ARGUMENT_TYPE.NUMBER],
            isRequired: true, enumProvider: commonEnumProviders.messages(),
        })],
        helpString: 'Scrolls the chat view to the specified message index. Index starts at 0.',
        callback: async (args: Record<string, any>, index: unknown) => {
            const { document, chat, snapshot, assertActive } = sourceNavigation('chat-jump', args);
            const messageIndex = Number(index);
            if (isNaN(messageIndex) || messageIndex < 0 || messageIndex >= snapshot.chat.length) {
                w.toastr.warning(popupT`Invalid message index: ${index}. Please enter a number between 0 and ${snapshot.chat.length}.`);
                w.console.warn(`WARN: Invalid message index provided for /chat-jump: ${index}. Max index: ${snapshot.chat.length}`);
                return '';
            }
            if (typeof host.sourceChat?.getFirstDisplayedMessageId !== 'function' || typeof host.sourceChat?.showMoreMessages !== 'function') return unsupported('/chat-jump (source history loading is not bound)');
            const firstDisplayedMessageId = host.sourceChat.getFirstDisplayedMessageId();
            if (isFinite(firstDisplayedMessageId) && messageIndex < firstDisplayedMessageId) {
                await host.sourceChat.showMoreMessages(firstDisplayedMessageId - messageIndex);
                await host.utils.delay(constants.debounce_timeout.quick);
                assertActive();
            }
            const messageElement = document!.querySelector<HTMLElement>(`#chat .mes[mesid="${messageIndex}"]`);
            if (messageElement && messageElement instanceof w.HTMLElement) {
                const elementRect = messageElement.getBoundingClientRect(), containerRect = chat!.getBoundingClientRect();
                chat!.scrollTo({ top: elementRect.top - containerRect.top + chat!.scrollTop, behavior: 'smooth' });
                host.utils.flashHighlight(w.jQuery(messageElement), 2000);
            } else {
                w.toastr.warning(popupT`Could not find element for message ${messageIndex}. It might not be rendered yet or the index is invalid.`);
                w.console.warn(`WARN: Element not found for message index ${messageIndex} in /chat-jump.`);
            }
            return '';
        },
    }));
    // Source utils.stringToRange deliberately uses parseInt and only the first
    // two hyphen-separated parts. Do not replace it with stricter ID parsing.
    const stringToRange = (input: string, min: number, max: number) => {
        let start: number, end: number;
        if (input.includes('-')) {
            const parts = input.split('-');
            start = parts[0] ? parseInt(parts[0], 10) : NaN;
            end = parts[1] ? parseInt(parts[1], 10) : NaN;
        } else start = end = parseInt(input, 10);
        return isNaN(start) || isNaN(end) || start > end || start < min || end > max ? null : { start, end };
    };
    if (host.browserDataEnabled) {
        const senderIndex = (at: unknown, length: number) => {
            const index = Number(at ?? (length - 1));
            return index < 0 || Object.is(index, -0) ? length + index : index;
        };
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'messages', aliases: ['message'],
            namedArgumentList: [
                new SlashCommandNamedArgument('names', popupT`show message author names`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'off', commonEnumProviders.boolean('onOff')()),
                new SlashCommandNamedArgument('hidden', popupT`include hidden messages`, [ARGUMENT_TYPE.BOOLEAN], false, false, 'on', commonEnumProviders.boolean('onOff')()),
                SlashCommandNamedArgument.fromProps({ name: 'role', typeList: [ARGUMENT_TYPE.STRING], enumList: commonEnumProviders.messageRoles() }),
            ],
            unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE], isRequired: true, enumProvider: commonEnumProviders.messages() })],
            callback: async (args: any, value: unknown) => {
                const { chat } = host.getChatSnapshot();
                const range = stringToRange(String(value), 0, chat.length - 1);
                if (!range) { w.console.warn('WARN: Invalid range provided for /messages command: ' + value); return ''; }
                const names = !host.utils.isFalseBoolean(args.names), hidden = host.utils.isTrueBoolean(args.hidden), role = args.role;
                if (role && !['system', 'assistant', 'user'].includes(role)) throw Error('Invalid role provided. Expected one of: system, assistant, user. Got: ' + role);
                const output = [];
                for (let index = range.start; index <= range.end; index++) {
                    const message = chat[index];
                    if (!message || !hidden && message.is_system) continue;
                    const narrator = message.extra?.type === 'narrator';
                    if (role && (narrator !== (role === 'system') || !!message.is_user !== (role === 'user'))) continue;
                    if (names) output.push(message.name + ': ' + message.mes);
                    else if (message.mes !== null) output.push(message.mes);
                }
                return output.join('\n\n');
            },
        }));
        for (const field of ['role', 'name'] as const) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'message-' + field,
            namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'at', typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '', enumProvider: commonEnumProviders.messages({ allowIdAfter: true }) })],
            unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING], enumProvider: field === 'role' ? commonEnumProviders.messageRoles : (executor: any) => {
                const { chat } = host.getChatSnapshot();
                const index = senderIndex(executor.namedArgumentList.find((arg: any) => arg.name === 'at')?.value, chat.length);
                return chat[index]?.is_user ? commonEnumProviders.personas()() : commonEnumProviders.characters('character')();
            } })],
            callback: async (args: any, input: unknown) => {
                const { chat } = host.getChatSnapshot();
                const index = senderIndex(args.at, chat.length), message = chat[index];
                if (!message) { w.toastr.warning(popupT`No message found at the specified index.`); return ''; }
                let value = String(input ?? '').trim();
                if (field === 'role') {
                    value = value.toLowerCase();
                    if (!['system', 'user', 'assistant'].includes(value)) return message.extra?.type === 'narrator' ? 'system' : message.is_user ? 'user' : 'assistant';
                } else if (!value) return message.name;
                return host.editMessageSender(index, field, value, args._abortController?.signal);
            },
        }));
    }
    if (host.browserDataEnabled && host.hideChatMessageRange) for (const unhide of [false, true]) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: unhide ? 'unhide' : 'hide',
        namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'name', typeList: ARGUMENT_TYPE.STRING, enumProvider: commonEnumProviders.messageNames })],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE], enumProvider: commonEnumProviders.messages() })],
        callback: async (args: { name?: unknown; _abortController?: { signal: AbortSignal } }, value: unknown) => {
            const last = host.getContext().chat.length - 1;
            const range = value ? stringToRange(String(value), 0, last) : { start: last, end: last };
            if (!range) { w.console.warn('WARN: Invalid range provided for /' + (unhide ? 'unhide' : 'hide') + ' command: ' + value); return ''; }
            await host.hideChatMessageRange(range.start, range.end, unhide, String(args.name ?? '').trim(), args._abortController?.signal);
            return '';
        },
    }));
    const getReasoningDetailsElements = (value: string): NodeListOf<HTMLElement> | null => {
        const document: Document | undefined = w.document;
        if (!document || w.parent !== w || document.defaultView !== w) return unsupported('reasoning visibility (isolated browser chat context is not loaded)');
        const snapshot = host.getChatSnapshot?.();
        if (!snapshot?.bound || !Array.isArray(snapshot.chat)) return unsupported('reasoning visibility (complete native chat snapshot is not loaded)');
        const last = snapshot.chat.length - 1;
        const range = value ? stringToRange(String(value), 0, last) : { start: last, end: last };
        if (!range) {
            w.toastr.warning(popupT`Invalid message ID or range: ${value}`);
            return null;
        }
        const selector = Array.from({ length: range.end - range.start + 1 }, (_, index) => `#chat [mesid="${range.start + index}"] .mes_reasoning_details`).join(',');
        const details = document.querySelectorAll<HTMLElement>(selector);
        if (!details.length) {
            w.toastr.warning(popupT`No reasoning blocks found for the specified messages.`);
            return null;
        }
        return details;
    };
    const reasoningVisibilityArgs = [SlashCommandArgument.fromProps({
        description: 'Message ID or range (e.g. 0-10). If not provided, the last message is used.',
        typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE], enumProvider: commonEnumProviders.messages(),
    })];
    for (const action of ['collapse', 'expand', 'toggle']) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: `reasoning-${action}`, aliases: [`${action}-reasoning`], unnamedArgumentList: reasoningVisibilityArgs,
        callback: (_args: unknown, value: { toString(): string }) => {
            const details = getReasoningDetailsElements(value.toString());
            if (!details) return '';
            details.forEach(element => {
                if (action === 'collapse' || action === 'toggle' && element.hasAttribute('open')) element.removeAttribute('open');
                else if (element.getAttribute('data-has-content') === 'true') element.setAttribute('open', '');
            });
            return '';
        },
    }));
    // One registry per approved browser realm, never shared with native display handles.
    const ActionLoaderToastMode = { NONE: 'none', STATIC: 'static', STOPPABLE: 'stoppable' } as const;
    type LoaderOptions = {
        slug?: string | null; blocking?: boolean; toastMode?: string; title?: string; message?: string;
        overlayContent?: HTMLElement | string | null; stopTooltip?: string; predisposed?: boolean;
        onStop?: () => unknown; onHide?: () => unknown;
    };
    const loaders = new Map<ActionLoaderHandle, { toast?: any; closing: boolean; stop?: () => unknown; hide?: () => unknown }>();
    let loaderSequence = 0, loaderPopup: any, legacyLoader: ActionLoaderHandle | undefined;
    const requireLoader = () => {
        if (!host.browserDataEnabled || !host.isLoaderActive?.()) return unsupported('action loader (an active approved browser is required)');
    };
    const createDefaultLoaderOverlay = () => {
        requireLoader();
        const overlay = w.document.createElement('div'), spinner = w.document.createElement('div');
        overlay.id = 'loader'; spinner.id = 'load-spinner'; spinner.className = 'fa-solid fa-gear fa-spin fa-3x';
        overlay.setAttribute('role', 'status'); overlay.setAttribute('aria-label', popupT`Loading`);
        overlay.append(spinner);
        return overlay;
    };
    const releaseLoader = async (handle: ActionLoaderHandle) => {
        const state = loaders.get(handle);
        if (!state) return;
        loaders.delete(handle);
        if (state.toast) w.toastr.clear(state.toast, { force: true });
        if (handle.isBlocking && loaderPopup) {
            for (const other of loaders.keys()) if (other.isBlocking) return;
            const popup = loaderPopup;
            loaderPopup = undefined;
            await popup.completeCancelled();
        }
    };
    const finishLoader = async (handle: ActionLoaderHandle, action: 'stop' | 'hide') => {
        const state = loaders.get(handle);
        if (!state || state.closing) return;
        state.closing = true;
        try {
            const callback = state[action];
            if (callback) await callback();
            else if (action === 'stop') host.sourceGeneration.stopGeneration();
        } catch (error) { w.console.error('Action loader callback failed', error); }
        finally { await releaseLoader(handle); }
    };
    class ActionLoaderHandle {
        static get EMPTY() { return new ActionLoaderHandle({ predisposed: true }); }
        readonly #id!: string;
        readonly #slug: string | null = null;
        readonly #blocking: boolean = true;
        get id() { return this.#id; }
        get slug() { return this.#slug; }
        get isBlocking() { return this.#blocking; }
        get isActive() { return loaders.has(this); }
        hide() { return finishLoader(this, 'hide'); }
        stop() { return finishLoader(this, 'stop'); }
        constructor({ blocking = true, toastMode = 'stoppable', slug = null, message = popupT`Generating...`,
            title = '', stopTooltip = popupT`Stop`, overlayContent, onStop, onHide, predisposed = false }: LoaderOptions = {}) {
            if (predisposed) return;
            requireLoader();
            if (loaders.size >= 16) throw Error('At most 16 action loaders may be active in this browser.');
            this.#id = 'loader_' + ++loaderSequence; this.#slug = slug; this.#blocking = blocking;
            const state = { closing: false, stop: onStop, hide: onHide, toast: undefined as any };
            loaders.set(this, state);
            try {
                if (blocking && !loaderPopup) {
                    const content = typeof overlayContent === 'string' || overlayContent instanceof w.HTMLElement ? overlayContent : createDefaultLoaderOverlay();
                    const popup = new host.popup.Popup(content, host.popup.POPUP_TYPE.DISPLAY, null, {
                        allowEscapeClose: false, cancelButton: false, transparent: true, animation: 'none', wide: true, large: true,
                        onClose: () => { if (loaderPopup === popup) loaderPopup = undefined; },
                    });
                    popup.dlg.classList.add('action-loader-modal');
                    loaderPopup = popup;
                    void popup.show();
                }
                if (toastMode === 'none') return;
                const body = w.document.createElement('div'), text = w.document.createElement('span');
                body.className = 'action-loader-toast'; body.dataset.loaderId = this.id; body.dataset.blocking = String(blocking);
                if (slug) body.dataset.slug = slug;
                text.className = 'action-loader-message'; text.textContent = message; body.append(text);
                if (toastMode === 'stoppable') {
                    const button = w.document.createElement('button');
                    button.type = 'button'; button.className = 'action-loader-stop interactable';
                    button.title = stopTooltip; button.textContent = popupT`Stop`;
                    button.addEventListener('click', (event: Event) => {
                        event.preventDefault(); event.stopPropagation(); button.disabled = true;
                        void this.stop();
                    });
                    body.append(button);
                }
                state.toast = w.toastr.info(w.jQuery(body), host.clean(title), { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false, escapeHtml: false });
            } catch (error) { void releaseLoader(this); throw error; }
        }
    }
    const showActionLoader = (options?: LoaderOptions) => new ActionLoaderHandle(options);
    const getActiveLoaderHandles = () => [...loaders.keys()];
    const getLoaderHandleById = (id: string) => {
        for (const handle of loaders.keys()) if (handle.id === id) return handle;
    };
    const hideActionLoader = async (handle?: ActionLoaderHandle | null) => {
        if (handle != null) {
            if (!loaders.has(handle)) return false;
            await handle.hide();
            return true;
        }
        const handles = getActiveLoaderHandles();
        for (const current of handles) await current.hide();
        return handles.length > 0;
    };
    const loader = { show: showActionLoader, hide: hideActionLoader, active: getActiveLoaderHandles, get: getLoaderHandleById,
        isBlocking: () => Boolean(loaderPopup), ToastMode: ActionLoaderToastMode, Handle: ActionLoaderHandle, createOverlay: createDefaultLoaderOverlay };
    const showLoader = () => {
        if (legacyLoader?.isActive) void legacyLoader.hide();
        legacyLoader = showActionLoader({ slug: 'legacy-loader', toastMode: 'none' });
    };
    const hideLoader = async () => {
        const previous = legacyLoader; legacyLoader = undefined;
        await previous?.hide();
    };
    if (host.browserDataEnabled) {
        const targets = { chat: '#chat', background: '#bg1', gallery: '#gallery', zoomedAvatar: 'div.zoomed_avatar' };
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'css-var', helpString: 'Set a temporary CSS custom property on matching elements in this browser view.',
            namedArgumentList: [
                SlashCommandNamedArgument.fromProps({ name: 'varname', description: 'CSS variable name (starting with double dashes)', isRequired: true }),
                SlashCommandNamedArgument.fromProps({ name: 'to', description: 'Target element', defaultValue: 'chat', enumList: Object.keys(targets) }),
            ],
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'CSS variable value', isRequired: true })],
            callback(args: Record<string, any>, value: string) {
                const target = args.to || 'chat';
                const fail = (message: string) => { w.toastr.error(message, undefined, { escapeHtml: true }); return ''; };
                if (typeof target !== 'string' || !Object.hasOwn(targets, target)) return fail(`Invalid target: ${target}`);
                if (!args.varname) return fail('CSS variable name is required');
                if (typeof args.varname !== 'string' || !args.varname.startsWith('--')) return fail('CSS variable names must start with "--"');
                const selector = targets[target as keyof typeof targets];
                const elements = w.document.querySelectorAll(selector);
                if (!elements.length) return fail(`No elements found for ${target} with selector "${selector}"`);
                for (const element of elements) element.style.setProperty(args.varname, value);
                return '';
            },
        }));
        // Help is a durable system row. Never render extension markup, run enum
        // providers or leave an executable macro in a stored example.
        const helpPages = {
            help: ['SillyTavern help', '/? slash — browser commands and arguments', '/? format — chat formatting', '/? hotkeys — keyboard shortcuts', '/? macros — text replacements'],
            formatting: ['Chat formatting', '**bold**, *italic*, `inline code`, > block quote, and fenced code blocks using three backticks.'],
            hotkeys: ['Keyboard shortcuts', 'Tab and Shift+Tab move between controls. Enter activates a focused button.'],
            macros: ['Macros', 'Use double braces around a name. Separate arguments with ::, for example {{getvar::key}}.'],
            slash_commands: ['Slash commands', 'Separate commands with | to pass the result forward. Use name=value for named arguments.'],
        };
        function browserHelpTopic(value: string): keyof typeof helpPages {
            switch (value.trim().toLowerCase()) {
                case 'slash': case 'commands': case 'slashes': case 'slash commands': case '1': return 'slash_commands';
                case 'format': case 'formatting': case 'formats': case 'chat formatting': case '2': return 'formatting';
                case 'hotkeys': case 'hotkey': case '3': return 'hotkeys';
                case 'macros': case 'macro': case '4': return 'macros';
                default: return 'help';
            }
        }
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: '?', aliases: ['help'], helpString: 'Get help on macros, chat formatting and commands.',
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'help topic', enumList: ['slash', 'macros', 'format', 'hotkeys'] })],
            async callback(args: Record<string, any>, value = '') {
                requireReturnFormatter('help', false);
                const type = browserHelpTopic(value);
                const [heading, ...lines] = helpPages[type];
                const literal = (text: string) => host.utils.escapeHtml(text).replaceAll('{', '&#123;').replaceAll('}', '&#125;');
                let content = `<h3>${heading}</h3>${lines.map(literal).join('<br>')}`;
                const append = (line: string) => {
                    content += '<br>' + literal(line);
                    if (content.length > 262144) throw new RangeError('Browser help exceeds the system message limit.');
                };
                if (type === 'slash_commands') {
                    const commands = SlashCommandParser.commands;
                    const names = new Map<SlashCommand, string[]>();
                    for (const key of Object.keys(commands).sort()) {
                        const command = commands[key], existing = names.get(command);
                        if (existing) existing.push(key);
                        else names.set(command, [key]);
                    }
                    for (const [command, keys] of names) {
                        const params = (command.namedArgumentList ?? []).map(arg => arg.name + (arg.isRequired ? '=<required>' : '=[optional]'));
                        const description = typeof command.helpString === 'string' ? command.helpString.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
                        append([keys.map(key => '/' + key).join(', '), ...params, description].filter(Boolean).join(' '));
                    }
                } else if (type === 'macros') {
                    const names = new Set(['char', 'user', 'getvar', 'setvar']);
                    for (const { key } of macros.MacrosParser) names.add(key);
                    for (const key of [...names].sort()) append('{{' + key + '}}');
                }
                return publishMessage('help', args, signal => host.sendSystemMessage(content, signal, type));
            },
        }));
        host.bindLoaderRetirement?.(() => {
            closeGallery?.();
            legacyLoader = undefined;
            for (const handle of loaders.keys()) void releaseLoader(handle);
        });
        const loaderClosure = (closure: any, name: string) => {
            if (!closure) return;
            if (!host.isSlashClosure(closure)) throw Error('Invalid argument for ' + name + '. This is not a closure.');
            return async () => {
                const local = closure.getCopy(); local.onProgress = null;
                await local.execute();
            };
        };
        for (const wrap of [false, true]) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: wrap ? 'loader-wrap' : 'loader-show',
            namedArgumentList: [
                ...['slug', 'message', 'title', 'stopTooltip', 'toast'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.STRING] })),
                SlashCommandNamedArgument.fromProps({ name: 'blocking', typeList: [ARGUMENT_TYPE.BOOLEAN] }),
                ...(wrap ? ['onStop'] : ['onStop', 'onHide']).map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.CLOSURE] })),
            ],
            unnamedArgumentList: wrap ? [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.CLOSURE], isRequired: true })] : [],
            async callback(args: Record<string, any>, value: any) {
                if (wrap && !host.isSlashClosure(value)) throw Error('Invalid unnamed argument. This is not a closure.');
                const message = String(args.message ?? popupT`Generating...`);
                const handle = showActionLoader({
                    slug: typeof args.slug === 'string' ? args.slug : wrap ? 'slash-wrap' : 'slash-show',
                    blocking: !host.utils.isFalseBoolean(String(args.blocking)),
                    toastMode: ['none', 'static'].includes(args.toast) ? args.toast : 'stoppable',
                    message: wrap ? message : w.DOMPurify.sanitize(message), title: String(args.title ?? ''), stopTooltip: args.stopTooltip,
                    onStop: loaderClosure(args.onStop, 'onStop'), onHide: wrap ? undefined : loaderClosure(args.onHide, 'onHide'),
                });
                if (!wrap) return handle.id;
                try { return (await value.getCopy().execute()).pipe; }
                finally { await handle.hide(); }
            },
        }));
        for (const stop of [false, true]) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: stop ? 'loader-stop' : 'loader-hide',
            namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'handle', typeList: [ARGUMENT_TYPE.STRING], isRequired: stop })],
            async callback(args: { handle?: string }) {
                if (!args.handle) {
                    if (!stop) return String(await hideActionLoader());
                    w.toastr.warning(popupT`No handle provided. You must specify which loader to stop.`);
                    return 'false';
                }
                const handle = getLoaderHandleById(args.handle);
                if (!handle) return 'false';
                await (stop ? handle.stop() : handle.hide());
                return 'true';
            },
        }));
    }
    // Source echoCallback, with actual browser toasts and owner-bound native closures.
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'echo', rawQuotes: true, returns: ARGUMENT_TYPE.STRING,
        namedArgumentList: [
            ...['title', 'severity', 'cssClass', 'color'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.STRING] })),
            ...['timeout', 'extendedTimeout'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.NUMBER] })),
            ...['preventDuplicates', 'awaitDismissal', 'escapeHtml', 'raw'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.BOOLEAN] })),
            SlashCommandNamedArgument.fromProps({ name: 'onClick', typeList: [ARGUMENT_TYPE.CLOSURE] }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        async callback(args: Record<string, any>, value: any) {
            if (value === '') { w.console.warn('WARN: No argument provided for /echo command'); return ''; }
            const toastr = w.toastr, isTrueBoolean = host.utils?.isTrueBoolean;
            if (typeof toastr?.getContainer !== 'function' || typeof isTrueBoolean !== 'function' || !w.DOMPurify) throw Error('/echo requires browser toastr, sanitizer and boolean helpers.');
            if (args.severity && !['error', 'warning', 'success', 'info'].includes(args.severity)) {
                toastr.warning(popupT`Invalid severity provided for /echo command: ${args.severity}`);
                args.severity = null;
            }
            value = String(value);
            let title = args.title || undefined;
            const options: Record<string, any> = {};
            if (args.timeout && !isNaN(parseInt(args.timeout))) options.timeOut = parseInt(args.timeout);
            if (args.extendedTimeout && !isNaN(parseInt(args.extendedTimeout))) options.extendedTimeOut = parseInt(args.extendedTimeout);
            if (isTrueBoolean(args.preventDuplicates)) options.preventDuplicates = true;
            if (args.cssClass) options.toastClass = args.cssClass;
            options.escapeHtml = args.escapeHtml !== undefined ? isTrueBoolean(args.escapeHtml) : true;
            const dismissal: { promise: Promise<string>; resolve(value: string): void } | undefined = isTrueBoolean(args.awaitDismissal) ? w.Promise.withResolvers() : undefined;
            if (dismissal) options.onHidden = () => dismissal.resolve(value);
            if (args.onClick) {
                if (host.isSlashClosure?.(args.onClick)) options.onclick = async () => {
                    args.onClick.onProgress = null;
                    await args.onClick.execute();
                };
                else toastr.warning(popupT`Invalid onClick provided for /echo command. This is not a closure`);
            }
            if (!options.escapeHtml) {
                if (title) title = w.DOMPurify.sanitize(title, { FORBID_TAGS: ['style'] });
                value = w.DOMPurify.sanitize(value, { FORBID_TAGS: ['style'] });
            }
            const toast = toastr[args.severity || 'info'](value, title, options);
            if (args.color) toast.css('background-color', args.color);
            return dismissal?.promise ?? value;
        },
    }));
    // Source SlashCommandReturnHelper presentation. Persistent chat returns use
    // the managed write-and-review boundary, never a local-only source row.
    const returnListValue = async (args: Record<string, any>, name: string, type: string, value: unknown, text: string) => {
        switch (type) {
            case 'object': return JSON.stringify(value);
            case 'pipe': return text;
            case 'none': return '';
            case 'console': w.console.info(value); return '';
            case 'chat-html': case 'chat-text':
            case 'popup-html': case 'popup-text': case 'toast-html': case 'toast-text': {
                const html = type.endsWith('html');
                requireReturnFormatter(name, html);
                const content = html ? w.DOMPurify.sanitize(new w.showdown.Converter().makeHtml(text)) : host.utils.escapeHtml(text);
                if (type.startsWith('chat')) {
                    if (typeof host.sendSystemMessage !== 'function') throw Error(`/${name} chat returns require approved native transcript publication.`);
                    return await publishMessage<string>(name, args, signal => host.sendSystemMessage(content, signal));
                }
                if (type.startsWith('popup')) {
                    if (typeof host.popup?.callGenericPopup !== 'function') throw Error(`/${name} popup returns require browser Popup.`);
                    await host.popup.callGenericPopup(content, host.popup.POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true, wide: true });
                } else {
                    if (typeof w.toastr?.info !== 'function') throw Error(`/${name} toast returns require browser toastr.`);
                    w.toastr.info(content, null, { escapeHtml: !html });
                }
                return '';
            }
            default: throw Error(`Unknown return type: ${type}`);
        }
    };
    const slashCharacterTarget = (name?: string) => {
        const context = host.getContext();
        const index = name ? host.findCharacter(name)?.index : context.characterId;
        const character = context.characters[index];
        if (!character) {
            w.toastr.warning(name ? 'Character "' + name + '" not found' : 'No character selected.', undefined, { escapeHtml: true });
            return;
        }
        return { index, character };
    };
    const prepareSlashAvatar = async (fields: Record<string, string>, signal: AbortSignal) => {
        let avatar = fields.avatar?.trim() ?? '';
        if (!avatar) { delete fields.avatar; return; }
        const active = () => {
            if (signal.aborted || !host.isLoaderActive()) throw Error('Avatar selection is no longer active.');
        };
        const show = async (dialog: any) => {
            const cancel = () => { void dialog.completeCancelled(); };
            signal.addEventListener('abort', cancel, { once: true });
            try {
                const result = await dialog.show();
                active();
                return result;
            } finally { signal.removeEventListener('abort', cancel); }
        };
        const { Popup, POPUP_TYPE, POPUP_RESULT } = host.popup;
        if (avatar.toLowerCase() === 'prompt') {
            if (!host.avatarFilePickerEnabled) throw Error('Avatar file selection requires account files approval.');
            active();
            // Script startup does not carry user activation. Open the native chooser
            // from a real input click, not a synthetic click on a hidden control.
            const input = w.document.createElement('input');
            input.type = 'file'; input.accept = 'image/png,image/apng,image/jpeg,image/webp';
            const label = w.document.createElement('label');
            label.append('Choose an avatar (PNG, JPEG or WebP, up to 4 MiB)', w.document.createElement('br'), input);
            const picker = new Popup(label, POPUP_TYPE.CONFIRM, '', { okButton: false });
            input.addEventListener('change', () => { void picker.completeAffirmative(); }, { once: true });
            input.addEventListener('cancel', () => { void picker.completeCancelled(); }, { once: true });
            const result = await show(picker);
            const file = input.files?.[0];
            if (result !== POPUP_RESULT.AFFIRMATIVE || !file) { delete fields.avatar; return; }
            if (!file.size || file.size > 4 * 1024 * 1024 || !input.accept.split(',').includes(file.type)) throw Error('Choose a PNG, JPEG or WebP avatar up to 4 MiB.');
            avatar = await host.utils.getBase64Async(file);
            active();
        }
        fields.avatar = avatar;
        if (host.utils.isFalseBoolean(fields.avatarPromptResize)) return;
        if (host.getAvatarResizeDisabled()) {
            w.toastr.warning('Avatar resizing is disabled in settings. The image will be uploaded as-is.');
            return;
        }
        active();
        const cropImage = await host.previewSlashAvatar(avatar);
        active();
        const crop = new Popup('Set the crop position of the avatar image', POPUP_TYPE.CROP, '', { cropImage });
        const cropped = await show(crop);
        if (!cropped) { delete fields.avatar; return; }
        fields.avatar = cropped;
        fields.avatarPromptResize = 'false';
    };
    host.bindSlashAvatar?.(prepareSlashAvatar);
    if (host.browserDataEnabled === true) for (const command of ['char-create', 'char-update']) {
        const creating = command === 'char-create';
        const fieldNames = ['name', 'description', 'firstMessage', 'personality', 'scenario', 'messageExamples', 'creatorNotes', 'systemPrompt',
            'postHistoryInstructions', 'creator', 'characterVersion', 'tags', 'favorite', 'avatar', 'avatarPromptResize', 'talkativeness', 'world', 'depthPrompt', 'depthPromptDepth', 'depthPromptRole'];
        const names = creating ? [...fieldNames, 'select'] : ['char', ...fieldNames];
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: command, returns: 'Character avatar key',
            namedArgumentList: names.map(name => {
                const boolean = ['favorite', 'avatarPromptResize', 'select'].includes(name);
                const numeric = name === 'talkativeness' || name === 'depthPromptDepth';
                return SlashCommandNamedArgument.fromProps({ name, isRequired: creating && name === 'name',
                    typeList: [boolean ? ARGUMENT_TYPE.BOOLEAN : numeric ? ARGUMENT_TYPE.NUMBER : ARGUMENT_TYPE.STRING],
                    ...(name === 'select' || name === 'avatarPromptResize' ? { defaultValue: 'true' } : {}),
                    ...(boolean ? { enumProvider: commonEnumProviders.boolean('trueFalse') } : {}),
                    ...(name === 'char' ? { enumProvider: commonEnumProviders.characters('character') } : {}),
                    ...(name === 'depthPromptRole' ? { enumList: commonEnumProviders.messageRoles() } : {}),
                });
            }),
            async callback(args: Record<string, any>) {
                const fields: Record<string, string> = {};
                for (const name of names) {
                    if (args[name] === undefined) continue;
                    if (typeof args[name] !== 'string') throw Error(name + ' must be text, not a closure or array.');
                    if (name !== 'char' && name !== 'select') fields[name] = args[name];
                }
                if (creating) {
                    if (!fields.name?.trim()) { w.toastr.warning('Character name is required'); return ''; }
                    return publishMessage(command, args, signal => host.createSlashCharacter(async () => {
                        await prepareSlashAvatar(fields, signal);
                        if (signal.aborted) throw signal.reason;
                        return fields;
                    }, !host.utils.isFalseBoolean(args.select)));
                }
                const target = slashCharacterTarget(args.char);
                if (!target) return '';
                const hasFields = () => Object.keys(fields).some(key => key !== 'avatarPromptResize' && (key !== 'avatar' || fields.avatar) && (key !== 'talkativeness' || !Number.isNaN(parseFloat(fields.talkativeness))));
                if (!hasFields()) {
                    w.toastr.warning('No fields provided to update');
                    return target.character.avatar;
                }
                return publishMessage(command, args, signal => host.updateSlashCharacter(target.index, target.character, async () => {
                    await prepareSlashAvatar(fields, signal);
                    if (hasFields()) return fields;
                    w.toastr.warning('No fields provided to update');
                    return null;
                }, signal));
            },
        }));
    }
    if (host.browserDataEnabled === true) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'char-delete', returns: 'true if the character was deleted, false otherwise',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'char', typeList: [ARGUMENT_TYPE.STRING], enumProvider: commonEnumProviders.characters('character') }),
            ...['deleteChats', 'silent'].map(name => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: commonEnumProviders.boolean('trueFalse') })),
        ],
        async callback(args: Record<string, any>) {
            for (const key of ['char', 'deleteChats', 'silent']) if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(key + ' must be text, not a closure or array.');
            const target = slashCharacterTarget(args.char);
            if (!target) return 'false';
            const deleteChats = host.utils.isTrueBoolean(args.deleteChats);
            const silent = host.utils.isTrueBoolean(args.silent);
            const { index, character } = target;
            const name = character.name, avatar = character.avatar;
            const confirm = async () => {
                if (!silent) {
                    const popup = host.popup;
                    const text = 'Are you sure you want to delete "' + name + '"' + (deleteChats ? ' and all associated chats' : '') + '? This action cannot be undone.';
                    const result = await popup.callGenericPopup(host.utils.escapeHtml(text), popup.POPUP_TYPE.CONFIRM);
                    if (result !== popup.POPUP_RESULT.AFFIRMATIVE) return false;
                }
                if (host.getContext().characters[index] !== character || name !== character.name || avatar !== character.avatar) throw Error('Character changed during deletion confirmation.');
                return true;
            };
            return publishMessage('char-delete', args, signal => host.deleteCharacter(index, character, deleteChats, confirm, signal));
        },
    }));
    if (host.browserDataEnabled === true) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'char-duplicate', aliases: ['dupe'], returns: 'Duplicated character avatar key',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'char', typeList: [ARGUMENT_TYPE.STRING], enumProvider: commonEnumProviders.characters('character') }),
            SlashCommandNamedArgument.fromProps({ name: 'select', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: commonEnumProviders.boolean() }),
        ],
        async callback(args: Record<string, any>) {
            for (const key of ['char', 'select']) if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(key + ' must be text, not a closure or array.');
            const target = slashCharacterTarget(args.char);
            if (!target) return '';
            return publishMessage('char-duplicate', args, () => host.duplicateCharacter(target.character.avatar, host.utils.isTrueBoolean(args.select)));
        },
    }));
    if (host.browserDataEnabled === true) {
        let manager: HTMLDialogElement | undefined;
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'chat-manager', aliases: ['chat-history', 'manage-chats'],
            helpString: 'Opens the chat manager for the current character/group.',
            callback(args: Record<string, any>) {
                assertGroupOwner();
                const { document, assertActive } = sourceNavigation('chat-manager', args);
                const { characterId: index, groupId, characters, chatId } = host.getContext();
                const group = groupId && enumGroups!.find(entry => entry.id === groupId);
                const character = !groupId && characters[index];
                if (!group && !character?.avatar) throw Error('Select a character or group before opening the chat manager.');
                if (manager?.open) return '';
                const scope = groupId ? { groupId } : { characterId: character.avatar.replace(/\.png$/, '') };
                const dialog = document.createElement('dialog');
                manager = dialog;
                dialog.id = 'select_chat_popup'; dialog.setAttribute('aria-labelledby', 'select_chat_title');
                dialog.style.cssText = 'box-sizing:border-box;width:min(38rem,96vw);max-height:94vh;padding:16px;background:#202124;color:#f3f4f5;color-scheme:dark;border:1px solid #45484d;border-radius:8px;font:15px/1.45 system-ui,sans-serif';
                const header = document.createElement('header'), title = document.createElement('strong'), close = document.createElement('button');
                header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px';
                title.id = 'select_chat_title'; title.style.overflowWrap = 'anywhere';
                title.textContent = 'Chats with ' + (group || character).name;
                close.id = 'select_chat_cross'; close.type = 'button'; close.textContent = 'Close';
                close.style.cssText = 'min-height:36px;padding-inline:12px;cursor:pointer';
                close.onclick = () => dialog.close(); header.append(title, close);
                const search = document.createElement('input'), list = document.createElement('div'), status = document.createElement('div');
                search.id = 'select_chat_search'; search.type = 'search'; search.maxLength = 256;
                search.placeholder = 'Search names or messages'; search.setAttribute('aria-label', search.placeholder);
                search.style.cssText = 'box-sizing:border-box;width:100%;margin:12px 0;padding:8px;font:inherit';
                list.id = 'select_chat_div'; list.style.cssText = 'max-height:54vh;overflow:auto';
                status.setAttribute('role', 'status'); status.style.color = '#bdc1c6';
                dialog.append(header, search, status, list);
                let generation = 0, timer: number | undefined, selecting = false;
                const current = (id: number) => id === generation && !selecting && manager === dialog && dialog.open && dialog.isConnected
                    && host.isLoaderActive() && !groupsRetired && !navigationRetired;
                dialog.onclose = () => {
                    w.clearTimeout(timer); dialog.remove();
                    if (manager === dialog) manager = undefined;
                };
                const load = async (id: number) => {
                    if (!current(id)) return;
                    try {
                        assertActive();
                        const rows = await host.request('history.brief', { ...scope, query: search.value });
                        if (!current(id)) return;
                        assertActive();
                        const stamp = (value: string | number) => typeof value === 'number' ? value : Date.parse(value);
                        rows.sort((a: any, b: any) => (stamp(b.last_mes) || 0) - (stamp(a.last_mes) || 0));
                        const items = document.createDocumentFragment();
                        for (const row of rows) {
                            const name = row.file_id, selected = name === chatId;
                            const wrapper = document.createElement('div'), button = document.createElement('button');
                            wrapper.className = 'select_chat_block_wrapper';
                            button.type = 'button'; button.className = 'select_chat_block'; button.setAttribute('file_name', name);
                            button.style.cssText = 'width:100%;display:grid;gap:3px;text-align:left;cursor:pointer;font:inherit;color:inherit;overflow-wrap:anywhere;padding:10px;border:0;border-top:1px solid #45484d;outline-offset:-3px;background:' + (selected ? '#384655' : 'transparent');
                            if (selected) { button.setAttribute('highlight', 'true'); button.setAttribute('aria-current', 'true'); }
                            const label = document.createElement('strong'), preview = document.createElement('span'), details = document.createElement('small');
                            label.className = 'select_chat_block_filename'; label.textContent = name;
                            preview.className = 'select_chat_block_mes'; preview.textContent = row.mes;
                            preview.style.cssText = 'overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical';
                            const date = stamp(row.last_mes);
                            details.style.color = '#bdc1c6';
                            details.textContent = (selected ? 'Current · ' : '') + row.chat_items + (row.chat_items === 1 ? ' message' : ' messages') + ' · ' + row.file_size
                                + (Number.isFinite(date) ? ' · ' + new Date(date).toLocaleString() : '');
                            button.append(label, preview, details); wrapper.append(button); items.append(wrapper);
                            button.onclick = async () => {
                                if (!current(id) || !list.contains(button)) return;
                                selecting = true; dialog.close();
                                try {
                                    assertActive();
                                    await host.openSourceChat(groupId ? { groupId } : { index }, name);
                                } catch (error) {
                                    if (host.isLoaderActive()) w.toastr.error(error instanceof Error ? error.message : 'Could not open chat.', undefined, { escapeHtml: true });
                                }
                            };
                        }
                        status.textContent = rows.length ? '' : search.value ? 'No matching chats.' : 'No saved chats.';
                        list.replaceChildren(items);
                    } catch (error) {
                        if (current(id)) status.textContent = error instanceof Error ? error.message : 'Could not load chats.';
                    }
                };
                search.oninput = () => {
                    const id = ++generation;
                    w.clearTimeout(timer); list.replaceChildren(); status.textContent = 'Searching…';
                    timer = w.setTimeout(() => void load(id), 200);
                };
                document.body.append(dialog); dialog.showModal();
                status.textContent = 'Loading chats…'; void load(generation);
                return '';
            },
        }));
        const openCharacter = async (command: string, args: Record<string, any>, index: number) => {
            const name = host.getContext().characters[index].name;
            await publishMessage(command, args, signal => host.openSourceChat({ index }, undefined, signal));
            return name;
        };
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'go', aliases: ['char'], returns: 'The character/group name',
            unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING], isRequired: true, enumProvider: commonEnumProviders.characters('all') })],
            async callback(args: Record<string, any>, name: string) {
                if (!name) return '';
                if (typeof name !== 'string') throw Error('Expected a character or group name.');
                const character = host.findCharacter(name);
                if (character) return openCharacter('go', args, character.index);
                assertGroupOwner();
                const group = enumGroups!.find(row => row.name.localeCompare(name, undefined, { sensitivity: 'base' }) === 0);
                if (!group) return '';
                await publishMessage('go', args, signal => host.openSourceChat({ groupId: group.id }, undefined, signal));
                return group.name;
            },
            helpString: 'Open a character or group by name. Changing the conversation requires a new review.',
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'random', returns: 'The character name',
            unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING], enumProvider: commonEnumProviders.tags('assigned') })],
            async callback(args: Record<string, any>, name = '') {
                if (typeof name !== 'string') throw Error('Expected a tag name.');
                const characters: { avatar: string }[] = host.getContext().characters;
                let index: number;
                if (name) {
                    const { tags, tagMap } = requireEnumSettings('tags');
                    const assigned = new Set(Object.values(tagMap).flat());
                    const query = name.toLowerCase();
                    let prefix, substring, exact;
                    for (const tag of tags) {
                        if (!assigned.has(tag.id)) continue;
                        const text = tag.name.toLowerCase();
                        if (text === query) { exact = tag.id; break; }
                        if (!prefix && text.startsWith(query)) prefix = tag.id;
                        if (!substring && text.includes(query)) substring = tag.id;
                    }
                    const id = exact ?? prefix ?? substring;
                    if (!id) return '';
                    const slots = new Map(characters.map((character, slot) => [character.avatar, slot]));
                    const matches = Object.keys(tagMap).filter(key => slots.has(key) && tagMap[key].includes(id));
                    if (!matches.length) return '';
                    index = slots.get(matches[Math.floor(Math.random() * matches.length)])!;
                } else {
                    if (!characters.length) return '';
                    index = Math.floor(Math.random() * characters.length);
                }
                return openCharacter('random', args, index);
            },
            helpString: 'Open a random character, optionally restricted to an assigned tag.',
        }));
    }
    if (host.browserDataEnabled === true) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'char-find', aliases: ['findchar'], returns: 'Character avatar key',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'tag', typeList: [ARGUMENT_TYPE.STRING], acceptsMultiple: true, enumProvider: commonEnumProviders.tags('assigned') }),
            SlashCommandNamedArgument.fromProps({ name: 'preferCurrent', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }),
            SlashCommandNamedArgument.fromProps({ name: 'quiet', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: commonEnumProviders.boolean() }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING], enumProvider: commonEnumProviders.characters('character') })],
        callback(args: Record<string, any>, name: unknown) {
            if (typeof name !== 'string') throw Error('name must be a string');
            for (const key of ['preferCurrent', 'quiet']) {
                if (Array.isArray(args[key]) || host.isSlashClosure?.(args[key])) throw Error(key + ' cannot be a closure or array');
            }
            if (args.tag !== undefined && (!Array.isArray(args.tag) || args.tag.some((tag: unknown) => typeof tag !== 'string'))) throw Error('tag must be an array of strings');
            const found = host.findCharacter(name, { tags: args.tag, preferCurrent: !host.utils.isFalseBoolean(args.preferCurrent), quiet: host.utils.isTrueBoolean(args.quiet) });
            return found ? host.getContext().characters[found.index].avatar : '';
        },
    }));
    if (host.browserDataEnabled === true) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'char-get', aliases: ['char-data'], returns: 'Character data as JSON or a specific field value',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'char', enumProvider: commonEnumProviders.characters('character') }),
            SlashCommandNamedArgument.fromProps({ name: 'field', enumList: ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
                'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version', 'tags', 'talkativeness', 'avatar', 'fav'] }),
            SlashCommandNamedArgument.fromProps({ name: 'return', defaultValue: 'pipe', enumList: ['pipe', 'object', 'popup-html', 'toast-html', 'console', 'none'] }),
        ],
        async callback(args: Record<string, any> = {}) {
            if (args.char !== undefined && typeof args.char !== 'string') throw Error('char must be text.');
            const context = host.getContext();
            // An explicit name prefers group order. Only the implicit target follows a temporary speaker.
            const index = args.char ? host.findCharacter(args.char)?.index : context.characterId;
            const card = index === undefined ? undefined : context.characters[index];
            if (!card) {
                w.toastr.warning(args.char ? `Character "${args.char}" not found` : 'No character selected and no char argument provided');
                return '';
            }
            const data = card.data ?? {}, field = args.field, type = args.return ?? 'pipe';
            const talkativeness = data.extensions?.talkativeness ?? card.talkativeness ?? 0.5;
            const fav = card.fav ?? data.extensions?.fav ?? false;
            const tags = data.tags ?? card.tags ?? [];
            const creatorNotes = data.creator_notes ?? card.creator_notes ?? card.creatorcomment ?? '';
            if (field) {
                if (typeof field !== 'string') return '';
                let value = Object.hasOwn(data, field) ? data[field] : undefined;
                if (value == null && Object.hasOwn(card, field)) value = card[field];
                if (field === 'chat' || field === 'avatar') value = card[field];
                if (field === 'talkativeness') value = talkativeness;
                if (field === 'fav') value = fav;
                if (field === 'creator_notes') value = creatorNotes;
                if (field === 'tags') value = Array.isArray(tags) ? tags.join(', ') : tags;
                if (value === undefined) return '';
                return returnListValue(args, 'char-get', type, value, String(value));
            }
            const result = {
                avatar: card.avatar, name: card.name, description: card.description ?? data.description ?? '',
                personality: card.personality ?? data.personality ?? '', scenario: card.scenario ?? data.scenario ?? '',
                first_mes: card.first_mes ?? data.first_mes ?? '', mes_example: card.mes_example ?? data.mes_example ?? '',
                creator_notes: creatorNotes, system_prompt: data.system_prompt ?? '', post_history_instructions: data.post_history_instructions ?? '',
                creator: data.creator ?? '', character_version: data.character_version ?? '', tags, talkativeness, fav,
                chat: card.chat, create_date: card.create_date,
            };
            const text = type === 'object' || type === 'console' || type === 'none' ? '' : JSON.stringify(result, null, 2);
            return returnListValue(args, 'char-get', type, result, text);
        },
    }));
    if (host.sourcePersonas === true) SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'persona-get', aliases: ['persona-data'], returns: 'Persona data or the selected field',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'persona', enumProvider: commonEnumProviders.personas({ allowPersonaKey: true }) }),
            SlashCommandNamedArgument.fromProps({ name: 'field', enumList: ['avatar', 'name', 'description', 'title', 'position', 'depth', 'role', 'lorebook', 'default', 'connections'] }),
            SlashCommandNamedArgument.fromProps({ name: 'return', defaultValue: 'pipe', forceEnum: true, enumList: messageReturnModes }),
        ],
        async callback(args: Record<string, any> = {}) {
            if (!catalog || !personaSettings) return unsupported('/persona-get requires a loaded Persona catalog');
            if (args.persona !== undefined && typeof args.persona !== 'string') throw Error('Persona requires a name or avatar key.');
            const names = personaSettings.personas as Record<string, string>;
            const avatar = findPersona(names, catalog.selectedId, args.persona ?? '', true);
            if (avatar === undefined) return '';
            const descriptors = personaSettings.persona_descriptions as Record<string, any>;
            const data = Object.hasOwn(descriptors, avatar) ? descriptors[avatar] : {};
            const persona: Record<string, unknown> = {
                avatar, name: names[avatar], description: data.description ?? '', title: data.title ?? '', position: data.position ?? 0,
                depth: data.depth ?? 2, role: data.role ?? 0, lorebook: data.lorebook ?? '', default: personaSettings.default_persona === avatar,
                connections: data.connections ?? [],
            };
            if (args.field && (typeof args.field !== 'string' || !Object.hasOwn(persona, args.field))) return '';
            const value = args.field ? persona[args.field] : persona;
            const type = args.return ?? 'pipe';
            const text = type === 'object' || type === 'console' || type === 'none' ? ''
                : typeof value === 'object' ? JSON.stringify(value, null, args.field ? undefined : 2) : String(value);
            return returnListValue(args, 'persona-get', type, value, text);
        },
    }));
    // Source tool-calling.js commands share the native per-realm registry. Direct
    // Slash invocation is explicit execution, not a provider tool-call batch.
    const assertFunctionTools = () => {
        if (host.browserDataEnabled !== true || typeof host.assertFunctionTools !== 'function') return unsupported('function tool commands (approved managed browser invocation is not bound)');
        host.assertFunctionTools();
    };
    const toolsEnumProvider = () => {
        assertFunctionTools();
        return host.functionTools.list().map((tool: { function: { name: string; description: string } }) =>
            new SlashCommandEnumValue(tool.function.name, tool.function.description, enumTypes.enum, enumIcons.closure));
    };
    // Source stores nested arguments as flat dotted scope variables. Never walk
    // or assign object paths: even __proto__ keys remain literal variable names.
    const assignToolVariables = (scope: { letVariable(name: string, value: unknown): void }, args: object, prefix: string) => {
        for (const [key, value] of Object.entries(args)) {
            const name = `${prefix}.${key}`;
            if (typeof value === 'object' && value !== null) {
                if (Array.isArray(value)) scope.letVariable(name, JSON.stringify(value));
                assignToolVariables(scope, value, name);
            } else scope.letVariable(name, value);
        }
    };
    type ToolSlashClosure = {
        getCopy(): ToolSlashClosure;
        onProgress: (() => void) | null;
        scope: { letVariable(name: string, value: unknown): void };
        execute(): Promise<{ pipe?: unknown; isError?: boolean; errorMessage?: string; isAborted?: boolean; abortReason?: string }>;
    };
    const toolClosureToFunction = (action: unknown, convertResult: (value: unknown) => unknown) => async (args?: unknown) => {
        // Every caller first checks the owning host's private closure identity.
        const closure = action as ToolSlashClosure;
        const localClosure = closure.getCopy();
        localClosure.onProgress = () => {};
        if (typeof args === 'object' && args !== null) assignToolVariables(localClosure.scope, args, 'arg');
        else if (args !== undefined) localClosure.scope.letVariable('arg', args);
        const result = await localClosure.execute();
        if (result.isError) throw Error(result.errorMessage || 'Function tool closure execution failed.');
        if (result.isAborted) throw Error(result.abortReason || 'Function tool closure execution aborted.');
        return convertResult(result.pipe);
    };
    const installToolSlashCommands = () => {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'tools-list', aliases: ['tool-list'],
            helpString: 'Gets a list of all registered tools in the OpenAI function JSON format. Use the <code>return</code> argument to specify the return value type.',
            returns: 'A list of all registered tools.',
            namedArgumentList: [SlashCommandNamedArgument.fromProps({
                name: 'return', description: 'The way how you want the return value to be provided', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'none', forceEnum: true,
                enumList: ['pipe', 'object', 'toast-html', 'toast-text', 'console', 'none'],
            })],
            async callback(args: Record<string, unknown> = {}) {
                assertFunctionTools();
                const returnType = String(args.return ?? 'popup-html').trim().toLowerCase();
                // list(), unlike the provider snapshot, never evaluates shouldRegister.
                const tools = host.functionTools.list();
                const text = ['object', 'console', 'none'].includes(returnType) ? '' : tools.map((tool: { function: { name: string; description: string; parameters: unknown } }) =>
                    `<div><b>${tool.function.name}</b></div><div><small>${tool.function.description}</small></div><pre class="justifyLeft wordBreakAll"><code class="flex padding5">${JSON.stringify(tool.function.parameters, null, 2)}</code></pre><hr>`).join('\n\n');
                return returnListValue(args, 'tools-list', returnType, tools, text);
            },
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'tools-invoke', aliases: ['tool-invoke'],
            helpString: 'Invokes a registered tool by name. The <code>parameters</code> argument MUST be a JSON-serialized object.',
            namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'parameters', description: 'The parameters to pass to the tool.', typeList: [ARGUMENT_TYPE.DICTIONARY], isRequired: true, acceptsMultiple: false })],
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'The name of the tool to invoke.', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, acceptsMultiple: false, forceEnum: true, enumProvider: toolsEnumProvider })],
            async callback(args: Record<string, any>, name: unknown) {
                assertFunctionTools();
                const signal = args?._abortController?.signal as { aborted?: boolean } | undefined;
                if (signal?.aborted) throw Error('/tools-invoke execution cancelled.');
                const result = await host.functionTools.invoke(String(name), args.parameters);
                assertFunctionTools();
                if (signal?.aborted) throw Error('/tools-invoke execution cancelled.');
                return result;
            },
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'tools-register', aliases: ['tool-register'],
            helpString: '<div>Registers a new tool with the tool registry.</div><ul><li>The <code>parameters</code> argument MUST be a JSON-serialized object with a valid JSON schema.</li><li>The unnamed argument MUST be a closure that accepts the function parameters as local script variables.</li></ul>',
            namedArgumentList: [
                SlashCommandNamedArgument.fromProps({ name: 'name', description: 'The name of the tool.', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, acceptsMultiple: false }),
                SlashCommandNamedArgument.fromProps({ name: 'description', description: 'A description of what the tool does.', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, acceptsMultiple: false }),
                SlashCommandNamedArgument.fromProps({ name: 'parameters', description: 'The parameters for the tool.', typeList: [ARGUMENT_TYPE.DICTIONARY], isRequired: true, acceptsMultiple: false }),
                SlashCommandNamedArgument.fromProps({ name: 'displayName', description: 'The display name of the tool.', typeList: [ARGUMENT_TYPE.STRING], acceptsMultiple: false }),
                SlashCommandNamedArgument.fromProps({ name: 'formatMessage', description: 'The closure to be executed to format the tool call message. Must return a string.', typeList: [ARGUMENT_TYPE.CLOSURE], isRequired: true, acceptsMultiple: false }),
                SlashCommandNamedArgument.fromProps({ name: 'shouldRegister', description: 'The closure to be executed to determine if the tool should be registered. Must return a boolean.', typeList: [ARGUMENT_TYPE.CLOSURE], acceptsMultiple: false }),
                SlashCommandNamedArgument.fromProps({ name: 'stealth', description: 'If true, a tool call result will not be shown in the chat and no follow-up generation will be performed.', typeList: [ARGUMENT_TYPE.BOOLEAN], acceptsMultiple: false, defaultValue: 'false' }),
            ],
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'The closure to be executed when the tool is invoked.', typeList: [ARGUMENT_TYPE.CLOSURE], isRequired: true, acceptsMultiple: false })],
            async callback(args: Record<string, unknown>, action: unknown) {
                assertFunctionTools();
                const { name, displayName, description, parameters, formatMessage, shouldRegister, stealth } = args;
                if (!host.isSlashClosure(action)) throw Error('The unnamed argument must be a closure.');
                if (typeof name !== 'string' || !name) throw Error('The "name" argument must be a non-empty string.');
                if (typeof description !== 'string' || !description) throw Error('The "description" argument must be a non-empty string.');
                if (typeof parameters !== 'string') throw Error('The "parameters" argument must be a JSON-serialized object.');
                let schema: unknown;
                try { schema = JSON.parse(parameters); }
                catch { throw Error('The "parameters" argument must be a JSON-serialized object.'); }
                if (displayName && typeof displayName !== 'string') throw Error('The "displayName" argument must be a string.');
                if (formatMessage && !host.isSlashClosure(formatMessage)) throw Error('The "formatMessage" argument must be a closure.');
                if (shouldRegister && !host.isSlashClosure(shouldRegister)) throw Error('The "shouldRegister" argument must be a closure.');
                host.functionTools.register({
                    name, displayName: String(displayName ?? ''), description, parameters: schema,
                    action: toolClosureToFunction(action, value => value),
                    ...(host.isSlashClosure(formatMessage) ? { formatMessage: toolClosureToFunction(formatMessage, value => String(value)) } : {}),
                    ...(host.isSlashClosure(shouldRegister) ? { shouldRegister: toolClosureToFunction(shouldRegister, value => host.utils.isTrueBoolean(value)) } : {}),
                    stealth: Boolean(stealth && host.utils.isTrueBoolean(String(stealth))),
                });
                return '';
            },
        }));
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'tools-unregister', aliases: ['tool-unregister'], helpString: 'Unregisters a tool from the tool registry.',
            unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'The name of the tool to unregister.', typeList: [ARGUMENT_TYPE.STRING], isRequired: true, acceptsMultiple: false, forceEnum: true, enumProvider: toolsEnumProvider })],
            async callback(_args: unknown, name: unknown) {
                assertFunctionTools();
                if (typeof name !== 'string' || !name) throw Error('The unnamed argument must be a non-empty string.');
                host.functionTools.unregister(name);
                return '';
            },
        }));
    };
    host.setToolSlashCommandsInstaller?.(() => {
        assertFunctionTools();
        installToolSlashCommands();
    });
    installToolSlashCommands();
    // Source variables.js listVariablesCallback.
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'listvar', aliases: ['listchatvar'], returns: 'JSON list of local variables',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'scope', description: 'filter variables by scope', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'all', forceEnum: true,
                enumList: [new SlashCommandEnumValue('all', 'All variables', enumTypes.enum, enumIcons.variable), new SlashCommandEnumValue('local', 'Local variables', enumTypes.enum, enumIcons.localVariable), new SlashCommandEnumValue('global', 'Global variables', enumTypes.enum, enumIcons.globalVariable)] }),
            SlashCommandNamedArgument.fromProps({ name: 'return', description: 'The way how you want the return value to be provided', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'popup-html', forceEnum: true,
                enumList: ['object', 'chat-html', 'popup-html', 'toast-html', 'console', 'none'] }),
        ],
        async callback(args: Record<string, any> = {}) {
            if (typeof host.readVariables !== 'function') throw Error('/listvar requires authorized browser variable snapshots.');
            const local = Object.entries(host.readVariables('chat')), global = Object.entries(host.readVariables('global'));
            const variables = [...local.map(([key, value]) => ({ key, value, scope: 'local' })), ...global.map(([key, value]) => ({ key, value, scope: 'global' }))];
            const scope = String(args.scope || '').toLowerCase().trim() || 'all';
            const sections: string[] = [];
            if (scope === 'all' || scope === 'local') {
                const chatId = host.getContext?.().getCurrentChatId?.();
                sections.push(`### Local variables (${chatId}):\n${local.length ? local.map(([key, value]) => `${key}: ${value}`).join('\n\n') : 'No local variables'}`);
            }
            if (scope === 'all' || scope === 'global') sections.push(`### Global variables:\n${global.length ? global.map(([key, value]) => `${key}: ${value}`).join('\n\n') : 'No global variables'}`);
            return returnListValue(args, 'listvar', args.return ?? 'popup-html', variables, sections.join('\n\n'));
        },
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'listinjects',
        namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'return', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'popup-html', forceEnum: true,
            enumList: ['pipe', 'object', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text', 'console', 'none'] })],
        async callback(args: Record<string, any> = {}) {
            if (typeof host.getContext !== 'function') throw Error('/listinjects requires authorized browser chat metadata.');
            const injects = host.getContext().chatMetadata.script_injects ?? {};
            const positions = [['NONE', -1], ['IN_PROMPT', 0], ['IN_CHAT', 1], ['BEFORE_PROMPT', 2]] as const;
            const rows = Object.entries<Record<string, unknown>>(injects).map(([id, inject]) => {
                const position = positions.find(([, value]) => value === inject.position)?.[0] ?? popupT`unknown`;
                return `* **${id}**: <code>${inject.value}</code> (${position}, ${popupT`depth`}: ${inject.depth}, ${popupT`scan`}: ${inject.scan ?? false}, ${popupT`role`}: ${inject.role ?? 0})`;
            }).join('\n');
            const text = `### ${popupT`Script injections:`}\n${rows || popupT`No script injections for the current chat`}`;
            return returnListValue(args, 'listinjects', args.return ?? 'popup-html', injects, text);
        },
    }));
    const popupCallback = async (args: Record<string, unknown> | null | undefined, value: unknown) => {
        const { popup, clean, utils, i18n } = host;
        if (typeof popup?.Popup?.show?.text !== 'function' || typeof clean !== 'function'
            || typeof utils?.isTrueBoolean !== 'function' || typeof utils?.isFalseBoolean !== 'function' || typeof i18n?.t !== 'function') {
            throw Error('/popup requires browser Popup, sanitizer, boolean helpers and localization.');
        }
        // Source slash-commands.js popupCallback: sanitize display HTML, not the pipe result.
        const safeBody = clean(value || '');
        const safeHeader = args?.header && typeof args?.header === 'string' ? clean(args.header) : null;
        const requestedResult = utils.isTrueBoolean(args?.result);
        const popupOptions = {
            allowVerticalScrolling: !utils.isFalseBoolean(args?.scroll),
            large: utils.isTrueBoolean(args?.large),
            wide: utils.isTrueBoolean(args?.wide),
            wider: utils.isTrueBoolean(args?.wider),
            transparent: utils.isTrueBoolean(args?.transparent),
            okButton: args?.okButton !== undefined && typeof args?.okButton === 'string' ? args.okButton : i18n.t`OK`,
            cancelButton: args?.cancelButton !== undefined && typeof args?.cancelButton === 'string' ? args.cancelButton : null,
            tooltip: args?.tooltip !== undefined && typeof args?.tooltip === 'string' ? args.tooltip : null,
        };
        const result = await popup.Popup.show.text(safeHeader, safeBody, popupOptions);
        return String(requestedResult ? result ?? '' : value);
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'popup', callback: popupCallback, returns: popupT`Popup text`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'scroll', description: popupT`allows vertical scrolling of the content`, typeList: [ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'true',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'large', description: popupT`show large popup`, typeList: [ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'wide', description: popupT`show wide popup`, typeList: [ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'wider', description: popupT`show wider popup`, typeList: [ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'transparent', description: popupT`show transparent popup`, typeList: [ARGUMENT_TYPE.BOOLEAN],
                enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'okButton', description: popupT`text for the OK button`, typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'OK',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'cancelButton', description: popupT`text for the Cancel button`, typeList: [ARGUMENT_TYPE.STRING],
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'result', description: popupT`if enabled, returns the popup result (as an integer) instead of the popup text. Resolves to 1 for OK and 0 cancel button, empty string for exiting out.`,
                typeList: [ARGUMENT_TYPE.BOOLEAN], enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'false',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'tooltip', description: popupT`tooltip text shown when hovering over the popup content area`, typeList: [ARGUMENT_TYPE.STRING],
            }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`popup text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: `
        <div>
            ${popupT`Shows a blocking popup with the specified text and buttons.`}
            ${popupT`Returns the popup text.`}
        </div>
        <div>
            <strong>${popupT`Example:`}</strong>
            <ul>
                <li>
                    <pre><code>/popup large=on wide=on okButton="Confirm" Please confirm this action.</code></pre>
                </li>
                <li>
                    <pre><code>/popup okButton="Left" cancelButton="Right" result=true Do you want to go left or right? | /echo 0 means right, 1 means left. Choice: {{pipe}}</code></pre>
                </li>
            </ul>
        </div>
    `,
    }));
    const inputCallback = async (args: Record<string, unknown> | null | undefined, prompt: unknown) => {
        const { popup, clean, utils, i18n } = host;
        if (typeof popup?.callGenericPopup !== 'function' || popup?.POPUP_TYPE?.INPUT === undefined
            || typeof clean !== 'function' || typeof utils?.isTrueBoolean !== 'function'
            || typeof utils?.delay !== 'function' || typeof i18n?.t !== 'function') {
            throw Error('/input requires browser Popup, sanitizer, boolean helpers, delay and localization.');
        }
        const safeValue = clean(prompt || '');
        const defaultInput = typeof args?.default === 'string' ? args.default : '';
        const options = {
            large: utils.isTrueBoolean(args?.large), wide: utils.isTrueBoolean(args?.wide),
            okButton: typeof args?.okButton === 'string' ? args.okButton : i18n.t`Ok`,
            rows: typeof args?.rows === 'string' ? isNaN(Number(args.rows)) ? 4 : Number(args.rows) : 4,
            placeholder: typeof args?.placeholder === 'string' ? args.placeholder : null,
            tooltip: typeof args?.tooltip === 'string' ? args.tooltip : null,
        };
        await utils.delay(1);
        const result = await popup.callGenericPopup(safeValue, popup.POPUP_TYPE.INPUT, defaultInput, options);
        await utils.delay(1);
        const cancelled = result === null || result === false;
        const handler = cancelled ? args?.onCancel : args?.onSuccess;
        if (handler) {
            if (typeof host.isSlashClosure !== 'function') throw Error('/input requires the browser SlashCommandClosure predicate.');
            if (!host.isSlashClosure(handler)) {
                throw Error(cancelled ? i18n.t`argument 'onCancel' must be a closure for command /input` : i18n.t`argument 'onSuccess' must be a closure for command /input`);
            }
            // The host predicate recognizes only closures in its private identity map.
            const closure = handler as { execute(): Promise<unknown> };
            await closure.execute();
        }
        return String(result || '');
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'input', aliases: ['prompt'], callback: inputCallback, returns: popupT`user input`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'default', description: popupT`default value of the input field`, typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'large', description: popupT`popup window will be shown larger in height, with more space for content (input field needs to be sized via 'rows' argument)`, typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'off', enumList: commonEnumProviders.boolean('onOff')() }),
            SlashCommandNamedArgument.fromProps({ name: 'wide', description: popupT`popup window will be shown wider, with a wider input field`, typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'off', enumList: commonEnumProviders.boolean('onOff')() }),
            SlashCommandNamedArgument.fromProps({ name: 'okButton', description: popupT`text for the ok button`, typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'Ok' }),
            SlashCommandNamedArgument.fromProps({ name: 'rows', description: popupT`number of rows for the input field (lines being displayed)`, typeList: [ARGUMENT_TYPE.NUMBER] }),
            SlashCommandNamedArgument.fromProps({ name: 'placeholder', description: popupT`placeholder text displayed in the input field when empty`, typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'tooltip', description: popupT`tooltip text shown when hovering over the input field`, typeList: [ARGUMENT_TYPE.STRING] }),
            SlashCommandNamedArgument.fromProps({ name: 'onSuccess', description: popupT`closure to execute when the ok button is clicked or the input is closed as successful (via Enter, etc)`, typeList: [ARGUMENT_TYPE.CLOSURE] }),
            SlashCommandNamedArgument.fromProps({ name: 'onCancel', description: popupT`closure to execute when the cancel button is clicked or the input is closed as cancelled (via Escape, etc)`, typeList: [ARGUMENT_TYPE.CLOSURE] }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text to display`, typeList: [ARGUMENT_TYPE.STRING] })],
        helpString: `<div>${popupT`Shows a popup with the provided text and an input field.`} ${popupT`The <code>default</code> argument is the default value of the input field, and the text argument is the text to display.`}</div>`,
    }));
    const buttonsCallback = async (args: Record<string, unknown> | null | undefined, text: unknown) => {
        const resolved = resolveVariable(args?.labels, '/buttons');
        let rawButtons: unknown;
        try { rawButtons = JSON.parse(String(resolved)); } catch { return ''; }
        if (!Array.isArray(rawButtons) || !rawButtons.length) return '';
        type ButtonLabel = { text: string; icon?: unknown; tooltip?: unknown };
        const buttons: ButtonLabel[] = [];
        for (const entry of rawButtons as unknown[]) {
            if (typeof entry === 'string' && entry) buttons.push({ text: entry });
            else if (typeof entry === 'object' && entry !== null && 'text' in entry && typeof entry.text === 'string' && entry.text) {
                buttons.push({ text: entry.text, icon: 'icon' in entry ? entry.icon : undefined, tooltip: 'tooltip' in entry ? entry.tooltip : undefined });
            } else return '';
        }
        const { popup, clean, utils, i18n } = host;
        if (typeof popup?.Popup !== 'function' || popup?.POPUP_TYPE?.TEXT === undefined || popup?.POPUP_RESULT?.AFFIRMATIVE === undefined
            || typeof clean !== 'function' || typeof utils?.isTrueBoolean !== 'function' || typeof i18n?.t !== 'function'
            || typeof w.document?.createElement !== 'function') {
            throw Error('/buttons requires browser DOM, Popup, sanitizer, boolean helpers and localization.');
        }
        const multiple = utils.isTrueBoolean(args?.multiple), toggled = new Set<number>();
        const resultToButton = new Map(buttons.map((button, index): [number, ButtonLabel] => [index + 2, button]));
        const safeValue = clean(text || '');
        const buttonContainer = w.document.createElement('div');
        buttonContainer.classList.add('flex-container', 'flexFlowColumn', 'wide100p');
        buttonContainer.style.display = 'flex'; buttonContainer.style.flexDirection = 'column';
        for (const [result, button] of resultToButton) {
            // Native buttons retain the source selectors while remaining keyboard accessible
            // in an opaque frame without the upstream page's global stylesheet.
            const element = w.document.createElement('button');
            element.type = 'button'; element.classList.add('menu_button', 'wide100p');
            if (multiple) {
                element.classList.add('toggleable'); element.dataset.toggleValue = String(result);
                element.setAttribute('aria-pressed', 'false');
                element.addEventListener('click', () => {
                    const selected = element.classList.toggle('toggled');
                    element.setAttribute('aria-pressed', String(selected));
                    element.style.backgroundColor = selected ? 'Highlight' : '';
                    element.style.color = selected ? 'HighlightText' : '';
                    if (selected) toggled.add(result); else toggled.delete(result);
                });
            } else {
                element.classList.add('result-control'); element.dataset.result = String(result);
            }
            if (button.icon) {
                const icon = w.document.createElement('i'); icon.className = `fa-solid ${button.icon}`;
                icon.style.marginRight = '0.5em'; element.appendChild(icon);
                const label = w.document.createElement('span'); label.textContent = button.text; element.appendChild(label);
            } else element.textContent = button.text;
            if (button.tooltip) { element.title = button.tooltip; element.dataset.i18n = '[title]' + button.tooltip; }
            buttonContainer.appendChild(element);
        }
        const scrollable = w.document.createElement('div'); scrollable.classList.add('scrollable-buttons-container');
        scrollable.style.overflowY = 'auto'; scrollable.style.minHeight = '0'; scrollable.appendChild(buttonContainer);
        const content = w.document.createElement('div'); content.innerHTML = safeValue; content.appendChild(scrollable);
        content.style.display = 'flex'; content.style.flexDirection = 'column'; content.style.maxHeight = '80vh';
        const instance = new popup.Popup(content, popup.POPUP_TYPE.TEXT, '', { okButton: multiple ? i18n.t`Ok` : i18n.t`Cancel`, allowVerticalScrolling: true });
        const result = await instance.show();
        if (multiple) return JSON.stringify(result === popup.POPUP_RESULT.AFFIRMATIVE ? [...toggled].map(value => resultToButton.get(value)?.text ?? '') : []);
        return typeof result === 'number' ? resultToButton.get(result)?.text ?? '' : '';
    };
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'buttons', callback: buttonsCallback, returns: popupT`clicked button label (or array of labels if multiple is enabled)`,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'labels', description: popupT`button labels - can be an array of strings or objects with text, tooltip, and icon properties`, typeList: [ARGUMENT_TYPE.LIST], isRequired: true }),
            SlashCommandNamedArgument.fromProps({ name: 'multiple', description: popupT`if enabled multiple buttons can be clicked/toggled, and all clicked buttons are returned as an array`, typeList: [ARGUMENT_TYPE.BOOLEAN], enumList: commonEnumProviders.boolean('trueFalse')(), defaultValue: 'false' }),
        ],
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: popupT`text`, typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: `<div>${popupT`Shows a blocking popup with the specified text and buttons.`} ${popupT`Returns the clicked button label into the pipe or empty string if canceled.`}</div><div>${popupT`Labels can be simple strings or objects with <code>text</code>, <code>tooltip</code>, and <code>icon</code> (Font Awesome class) properties.`}</div>`,
    }));
    const slashCommands = {
        generateSystemMessage,
        sendNarratorMessage,
        sendMessageAs,
        executeSlashCommandsWithOptions: (..._args: any[]): any => unsupported('executeSlashCommandsWithOptions (STscript execution)'),
        registerSlashCommand: SlashCommandParser.addCommand.bind(SlashCommandParser),
        async executeSlashCommands(text: string, handleParserErrors = true, scope: any = null, handleExecutionErrors = false, parserFlags: any = null, abortController: any = null, onProgress: any = null) {
            return slashCommands.executeSlashCommandsWithOptions(text, { handleParserErrors, scope, handleExecutionErrors, parserFlags, abortController, onProgress });
        },
    };

    const quickReplyOwnerDocument = w.document, quickReplyOwnerRoot = quickReplyOwnerDocument?.documentElement, quickReplyOwnerParent = w.parent;
    const quickReplyViews = new Set<{ hide(): void }>();
    let quickReplyRetired = false;
    const quickReplyOwnerActive = () => !quickReplyRetired && quickReplyOwnerDocument && w.document === quickReplyOwnerDocument
        && quickReplyOwnerDocument.defaultView === w && quickReplyOwnerDocument.documentElement === quickReplyOwnerRoot && w.parent === quickReplyOwnerParent
        && (typeof host.isQuickReplyUiActive !== 'function' || host.isQuickReplyUiActive());
    const retireQuickReplyViews = () => {
        quickReplyRetired = true;
        for (const view of quickReplyViews) view.hide();
    };
    w.addEventListener?.('pagehide', retireQuickReplyViews, { once: true });
    w.addEventListener?.('freeze', retireQuickReplyViews, { once: true });
    const quickReplyDocument = () => {
        if (!quickReplyOwnerActive()) { retireQuickReplyViews(); return unsupported('Quick Reply menu DOM (owning browser realm stopped or changed)'); }
        return quickReplyOwnerDocument;
    };
    const quickReplyCanInteract = (root: any) => {
        if (!quickReplyOwnerActive()) { retireQuickReplyViews(); return false; }
        return root?.isConnected && root.ownerDocument === quickReplyOwnerDocument;
    };
    class SubMenu {
        itemList: any[]; isActive = false; root: any;
        private placement = 0;
        constructor(items: any[]) {
            this.itemList = items;
            for (const item of items) item.onExpand = () => { for (const other of items) if (other !== item) other.collapse(); };
        }
        render() {
            const document = quickReplyDocument();
            if (!this.root) {
                this.root = document.createElement('ul');
                this.root.className = 'list-group ctx-menu ctx-sub-menu'; this.root.setAttribute('role', 'menu');
                Object.assign(this.root.style, { position: 'fixed', zIndex: '2147483647', listStyle: 'none', margin: '0', padding: '4px', background: 'Canvas', color: 'CanvasText', border: '1px solid', maxHeight: '90vh', maxWidth: '90vw', overflow: 'auto' });
                for (const item of this.itemList) this.root.append(item.render());
            }
            quickReplyDocument();
            return this.root;
        }
        show(parent: any) {
            quickReplyDocument();
            if (this.isActive || !quickReplyCanInteract(parent)) return;
            this.render();
            if (!quickReplyCanInteract(parent)) return;
            parent.append(this.root); this.isActive = true; quickReplyViews.add(this);
            const placement = ++this.placement;
            const anchor = parent.getBoundingClientRect();
            this.root.style.left = `${anchor.right}px`; this.root.style.top = `${anchor.top}px`;
            const fit = () => {
                if (!this.isActive || placement !== this.placement) return;
                if (!quickReplyCanInteract(this.root)) { this.hide(); return; }
                const rect = this.root.getBoundingClientRect();
                this.root.style.top = `${Math.max(5, Math.min(anchor.top, w.innerHeight - 5 - rect.height))}px`;
                if (rect.right > w.innerWidth - 5) this.root.style.left = `${Math.max(5, anchor.left - rect.width)}px`;
            };
            if (w.requestAnimationFrame) w.requestAnimationFrame(fit); else fit();
        }
        hide() {
            this.placement++;
            for (const item of this.itemList) item.collapse();
            this.root?.remove();
            if (this.root) { this.root.style.top = ''; this.root.style.left = ''; this.root.style.right = ''; }
            this.isActive = false;
            quickReplyViews.delete(this);
        }
        toggle(parent: any) { if (this.isActive) this.hide(); else this.show(parent); }
    }
    class MenuItem {
        icon: any; showLabel: any; label: string; title: any; value: any; callback: any;
        childList: any[]; subMenu: any; root: any; onExpand: any;
        constructor(icon: any, showLabel: any, label: string, title: any, value: any, callback: any, children: any[] = []) {
            this.icon = icon; this.showLabel = showLabel; this.label = label; this.title = title;
            this.value = value; this.callback = callback; this.childList = children;
        }
        render() {
            const document = quickReplyDocument();
            if (this.root) return this.root;
            const item = document.createElement('li'); this.root = item;
            item.className = 'list-group-item ctx-item'; item.title = this.title || this.value || '';
            item.setAttribute('role', 'menuitem'); item.tabIndex = 0;
            Object.assign(item.style, { padding: '6px 10px', display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', whiteSpace: 'nowrap' });
            if (this.callback) item.addEventListener('click', (event: any) => { if (quickReplyCanInteract(item)) return this.callback(event, this); });
            const icon = document.createElement('span'); icon.className = 'qr--button-icon fa-solid';
            if (this.icon) icon.classList.add(this.icon); else { icon.classList.add('qr--hidden'); icon.hidden = true; }
            icon.setAttribute('aria-hidden', 'true'); item.append(icon);
            // Native hosts do not require the upstream icon font: keep literal labels visible.
            const label = document.createElement('span'); label.className = 'qr--button-label'; label.textContent = this.label; item.append(label);
            if (this.childList.length) {
                item.classList.add('ctx-has-children'); this.subMenu = new SubMenu(this.childList);
                const trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'ctx-expander';
                trigger.textContent = '⋮'; trigger.setAttribute('aria-label', `Submenu: ${this.label}`);
                trigger.addEventListener('click', (event: any) => { event.stopPropagation(); this.toggle(); }); item.append(trigger);
                item.addEventListener('mouseover', (event: any) => {
                    if (!trigger.contains(event.target) && !this.subMenu.root?.contains(event.target)) this.expand();
                });
                item.addEventListener('mouseleave', () => this.collapse());
            }
            item.addEventListener('keydown', (event: any) => {
                if (event.target !== item || !quickReplyCanInteract(item)) return;
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); item.click(); }
                else if (event.key === 'ArrowRight' && this.subMenu) { event.preventDefault(); event.stopPropagation(); this.expand(); this.subMenu.root.querySelector('[role=menuitem]')?.focus(); }
            });
            return item;
        }
        expand() { if (!quickReplyCanInteract(this.root)) return; this.subMenu?.show(this.root); if (quickReplyCanInteract(this.root)) this.onExpand?.(); }
        collapse() { this.subMenu?.hide(); }
        toggle() { if (this.subMenu?.isActive) this.collapse(); else this.expand(); }
    }
    class MenuHeader extends MenuItem {
        constructor(label: string) { super(null, null, label, null, null, null, []); }
        render() {
            const document = quickReplyDocument();
            if (!this.root) {
                this.root = document.createElement('li'); this.root.className = 'list-group-item ctx-header';
                this.root.textContent = this.label; Object.assign(this.root.style, { padding: '6px 10px', fontWeight: 'bold' });
                this.root.setAttribute('role', 'presentation');
            }
            return this.root;
        }
    }
    class ContextMenu {
        itemList: any[]; isActive = false; root: any; menu: any;
        private escape = (event: any) => { if (event.key === 'Escape') { event.stopPropagation(); this.hide(); } };
        constructor(qr: any) {
            this.itemList = this.build(qr).children;
            for (const item of this.itemList) item.onExpand = () => { for (const other of this.itemList) if (other !== item) other.collapse(); };
        }
        build(qr: any, chainedMessage: string | null = null, hierarchy: any[] = [], labelHierarchy: string[] = [], budget = { items: 0 }) {
            if (hierarchy.length > 32 || ++budget.items > 4096) throw Error('Quick Reply context menu exceeds 32 levels or 4096 items.');
            const tree: any = { icon: qr.icon, showLabel: qr.showLabel, label: qr.label, title: qr.title,
                message: (chainedMessage && qr.message ? `${chainedMessage} | ` : '') + qr.message, children: [] };
            for (const link of qr.contextList) {
                if (!link.set || hierarchy.includes(link.set)) continue;
                if (++budget.items > 4096) throw Error('Quick Reply context menu exceeds 4096 items.');
                const nextHierarchy = [...hierarchy, link.set], nextLabels = [...labelHierarchy, tree.label];
                tree.children.push(new MenuHeader(link.set.name));
                const own = link.set.qrList.includes(qr);
                for (const subQr of link.set.qrList) {
                    if (own ? !subQr.isHidden || !subQr.icon : subQr.isHidden) continue;
                    const sub = this.build(subQr, link.isChained ? tree.message : null, nextHierarchy, nextLabels, budget);
                    tree.children.push(new MenuItem(sub.icon, sub.showLabel, sub.label, sub.title, sub.message, (event: any) => {
                        event.stopPropagation();
                        const finalQr = Object.assign(Object.create(Object.getPrototypeOf(subQr)), subQr);
                        finalQr.message = sub.message.replace(/%%parent(-\d+)?%%/g, (_: string, index: string) => nextLabels.slice(parseInt(index ?? '-1'))[0]);
                        return link.set.execute(finalQr);
                    }, sub.children));
                }
            }
            return tree;
        }
        render() {
            const document = quickReplyDocument();
            if (!this.root) {
                this.root = document.createElement('div'); this.root.className = 'ctx-blocker';
                Object.assign(this.root.style, { position: 'fixed', inset: '0', zIndex: '2147483646' });
                this.root.addEventListener('click', () => this.hide());
                const shell = new SubMenu(this.itemList); this.menu = shell.render();
                this.menu.classList.remove('ctx-sub-menu'); this.root.append(this.menu);
            }
            quickReplyDocument();
            return this.root;
        }
        show({ clientX, clientY }: { clientX: number; clientY: number }) {
            const document = quickReplyDocument();
            if (this.isActive) return;
            this.render();
            document.body.append(this.root); this.isActive = true; quickReplyViews.add(this);
            this.menu.style.left = `${clientX}px`; this.menu.style.top = 'auto'; this.menu.style.bottom = `${w.innerHeight - clientY}px`;
            const rect = this.menu.getBoundingClientRect();
            this.menu.style.left = `${Math.max(5, Math.min(clientX, w.innerWidth - 5 - rect.width))}px`;
            if (rect.top < 5) { this.menu.style.bottom = 'auto'; this.menu.style.top = '5px'; }
            document.addEventListener('keydown', this.escape);
            this.menu.querySelector('[role=menuitem]')?.focus();
        }
        hide() {
            this.root?.remove(); for (const item of this.itemList) item.collapse(); this.isActive = false;
            quickReplyOwnerDocument?.removeEventListener('keydown', this.escape);
            quickReplyViews.delete(this);
        }
        toggle(event: { clientX: number; clientY: number }) { if (this.isActive) this.hide(); else this.show(event); }
    }

    // Caller-owned Source QuickReply execution only. Importing does not subscribe
    // or grant sends; bindLifecycle is an explicit native bridge extension.
    class AutoExecuteHandler {
        settings: any;
        preventAutoExecuteStack: any[] = [];
        private lifecycle?: { ready: Promise<void>; dispose(): void };

        constructor(settings: any) { this.settings = settings; }

        checkExecute() { return this.settings.isEnabled && !this.preventAutoExecuteStack.slice(-1)[0]; }

        async performAutoExecute(qrList: any[], shouldContinue?: () => boolean) {
            for (const qr of qrList) {
                if (shouldContinue && !shouldContinue()) break;
                this.preventAutoExecuteStack.push(qr.preventAutoExecute);
                try {
                    await qr.execute({ isAutoExecute: true });
                } catch (error) {
                    w.console.warn('[QR2]', error);
                } finally {
                    this.preventAutoExecuteStack.pop();
                }
            }
        }

        getCommands(eventName: string) {
            const getFromConfig = (config: any) => config?.setList?.map((link: any) => link.set ? link.set.qrList.filter((qr: any) => qr[eventName]) : [])?.flat() ?? [];
            return [...getFromConfig(this.settings.config), ...getFromConfig(this.settings.chatConfig), ...getFromConfig(this.settings.charConfig)];
        }

        async handleStartup() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeOnStartup'));
        }

        async handleUser() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeOnUser'));
        }

        async handleAi() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeOnAi'));
        }

        async handleChatChanged() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeOnChatChange'));
        }

        async handleGroupMemberDraft() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeOnGroupMemberDraft'));
        }

        async handleNewChat() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeOnNewChat'));
        }

        async handleBeforeGeneration() {
            if (!this.checkExecute()) return;
            await this.performAutoExecute(this.getCommands('executeBeforeGeneration'));
        }

        async handleWIActivation(entries: any[]) {
            if (!this.checkExecute() || !Array.isArray(entries) || entries.length === 0) return;
            const automationIds = entries.map(entry => entry.automationId).filter(Boolean);
            if (automationIds.length === 0) return;
            const getFromConfig = (config: any) => config?.setList
                ?.map((link: any) => link.set ? link.set.qrList.filter((qr: any) => qr.automationId && automationIds.includes(qr.automationId)) : [])
                ?.flat() ?? [];
            await this.performAutoExecute([
                ...getFromConfig(this.settings.config), ...getFromConfig(this.settings.chatConfig), ...getFromConfig(this.settings.charConfig),
            ]);
        }

        /** Explicit native bridge API. The caller owns all settings and replies. */
        bindLifecycle() {
            if (this.lifecycle) return this.lifecycle;
            if (host.browserDataEnabled !== true || typeof host.getContext !== 'function' || !Array.isArray(host.getContext().chat)) {
                return unsupported('Quick Reply automatic lifecycle (approved browser chat context is not bound)');
            }
            const source = host.eventSource, events = host.events;
            let retired = false, ready = false, depth = 0, work = 0;
            const pending: (() => Promise<void>)[] = [], subscriptions: [string, (...args: any[]) => Promise<void>][] = [];
            const dispose = () => {
                if (retired) return;
                retired = true; pending.length = 0;
                for (const [event, listener] of subscriptions) source.removeListener(event, listener);
                subscriptions.length = 0;
                w.removeEventListener?.('pagehide', dispose); w.removeEventListener?.('freeze', dispose);
            };
            const execute = async (flag: string, entries?: any[]) => {
                if (retired || !this.checkExecute()) return;
                if (depth === 0 && ready) work = 0;
                if (++depth > 32) { depth--; dispose(); throw Error('Quick Reply automatic lifecycle exceeds 32 nested events.'); }
                try {
                    let replies;
                    if (flag === 'automationId') {
                        const ids = Array.isArray(entries) ? entries.map(entry => entry?.automationId).filter(Boolean) : [];
                        if (!ids.length) return;
                        const from = (config: any) => config?.setList?.flatMap((link: any) => link.set?.qrList.filter((qr: any) => qr.automationId && ids.includes(qr.automationId)) ?? []) ?? [];
                        replies = [...from(this.settings.config), ...from(this.settings.chatConfig), ...from(this.settings.charConfig)];
                    } else replies = this.getCommands(flag);
                    work += replies.length;
                    if (work > 4096) { dispose(); throw Error('Quick Reply automatic lifecycle exceeds 4096 reply occurrences per event flow.'); }
                    await this.performAutoExecute(replies, () => !retired);
                } finally { depth--; }
            };
            const subscribe = (event: string, run: (...args: any[]) => Promise<void>, first = false) => {
                const listener = async (...args: any[]) => {
                    if (retired) return;
                    if (!ready) {
                        if (pending.length >= 128) { dispose(); throw Error('Quick Reply automatic startup exceeds 128 queued events.'); }
                        pending.push(() => run(...args)); return;
                    }
                    await run(...args);
                };
                subscriptions.push([event, listener]);
                if (first) source.makeFirst(event, listener); else source.on(event, listener);
            };
            subscribe(events.USER_MESSAGE_RENDERED, () => execute('executeOnUser'), true);
            subscribe(events.CHARACTER_MESSAGE_RENDERED, id => host.getContext().chat[id]?.mes === '...' ? Promise.resolve() : execute('executeOnAi'), true);
            subscribe(events.CHAT_CHANGED, () => execute('executeOnChatChange'));
            subscribe(events.GROUP_MEMBER_DRAFTED, () => execute('executeOnGroupMemberDraft'));
            subscribe(events.CHAT_CREATED, () => execute('executeOnNewChat'));
            subscribe(events.GROUP_CHAT_CREATED, () => execute('executeOnNewChat'));
            subscribe(events.WORLD_INFO_ACTIVATED, entries => execute('automationId', entries));
            subscribe(events.GENERATION_AFTER_COMMANDS, (_type, _options, dryRun = false) => {
                const context = host.getContext();
                return dryRun || context.groupId && context.characterId === undefined ? Promise.resolve() : execute('executeBeforeGeneration');
            });
            w.addEventListener?.('pagehide', dispose); w.addEventListener?.('freeze', dispose);
            const startup = Promise.resolve().then(async () => {
                await execute('executeOnStartup');
                while (!retired && pending.length) await pending.shift()!();
                ready = !retired;
            });
            void startup.catch((error: unknown) => { dispose(); host.diagnostic?.(error); });
            this.lifecycle = { ready: startup, dispose };
            return this.lifecycle;
        }
    }

    // Upstream sse-stream.js EventSourceStream: byte decoding, multiline payloads,
    // sticky IDs and completed-event boundaries. EOF never dispatches an unfinished event.
    class EventSourceStream {
        readable: ReadableStream; writable: WritableStream;
        constructor() {
            const decoder = new w.TextDecoderStream('utf-8');
            let buffer = '', lastEventId = '';
            const parser = new w.TransformStream({ transform(chunk: string, controller: TransformStreamDefaultController) {
                buffer += chunk;
                const chunks = buffer.split(/\r\n\r\n|\r\r|\n\n/g); buffer = chunks.pop()!;
                for (const chunk of chunks) {
                    let eventType = '', data = '';
                    for (const line of chunk.split(/\n|\r|\r\n/g)) {
                        const match = /([^:]+)(?:: ?(.*))?/.exec(line);
                        if (!match) continue;
                        const [, field, value = ''] = match;
                        if (field === 'event') eventType = value;
                        if (field === 'data') data += `${value}\n`;
                        if (field === 'id' && !value.includes('\0')) lastEventId = value;
                    }
                    if (data !== '') controller.enqueue(new w.MessageEvent(eventType || 'message', { data: data.slice(0, -1), lastEventId }));
                }
            } });
            this.readable = decoder.readable.pipeThrough(parser); this.writable = decoder.writable;
        }
    }
    let worldSnapshot: { names: string[]; selected: string[]; settings: Record<string, any> } | undefined;
    const worldState = () => {
        if (!worldSnapshot) return unsupported('World Info settings (catalog snapshot is not loaded)');
        return worldSnapshot;
    };
    const worldClone = (value: any) => JSON.parse(JSON.stringify(value));
    const newWorldInfoEntryDefinition: Record<string, any> = {
        key: { default: [], type: 'array' }, keysecondary: { default: [], type: 'array' },
        comment: { default: '', type: 'string' }, content: { default: '', type: 'string' },
        constant: { default: false, type: 'boolean' }, vectorized: { default: false, type: 'boolean' },
        selective: { default: true, type: 'boolean' }, selectiveLogic: { default: 0, type: 'enum' },
        addMemo: { default: false, type: 'boolean' }, order: { default: 100, type: 'number' }, position: { default: 0, type: 'number' },
        disable: { default: false, type: 'boolean' }, ignoreBudget: { default: false, type: 'boolean' },
        excludeRecursion: { default: false, type: 'boolean' }, preventRecursion: { default: false, type: 'boolean' },
        matchPersonaDescription: { default: false, type: 'boolean' }, matchCharacterDescription: { default: false, type: 'boolean' },
        matchCharacterPersonality: { default: false, type: 'boolean' }, matchCharacterDepthPrompt: { default: false, type: 'boolean' },
        matchScenario: { default: false, type: 'boolean' }, matchCreatorNotes: { default: false, type: 'boolean' },
        delayUntilRecursion: { default: 0, type: 'number' }, probability: { default: 100, type: 'number' },
        useProbability: { default: true, type: 'boolean' }, depth: { default: 4, type: 'number' },
        outletName: { default: '', type: 'string' }, group: { default: '', type: 'string' },
        groupOverride: { default: false, type: 'boolean' }, groupWeight: { default: 100, type: 'number' },
        scanDepth: { default: null, type: 'number?' }, caseSensitive: { default: null, type: 'boolean?' },
        matchWholeWords: { default: null, type: 'boolean?' }, useGroupScoring: { default: null, type: 'boolean?' },
        automationId: { default: '', type: 'string' }, role: { default: 0, type: 'enum' },
        sticky: { default: null, type: 'number?' }, cooldown: { default: null, type: 'number?' }, delay: { default: null, type: 'number?' },
        characterFilterNames: { default: [], type: 'array', excludeFromTemplate: true },
        characterFilterTags: { default: [], type: 'array', excludeFromTemplate: true },
        characterFilterExclude: { default: false, type: 'boolean', excludeFromTemplate: true },
        triggers: { default: [], type: 'array', arrayFilter: (value: string) => constants.GENERATION_TYPE_TRIGGERS.includes(value) },
    };
    const newWorldInfoEntryTemplate = Object.fromEntries(Object.entries(newWorldInfoEntryDefinition).filter(([, value]) => !value.excludeFromTemplate).map(([key, value]) => [key, value.default]));
    const worldInfo: Record<string, any> = {
        DEFAULT_DEPTH: 4, DEFAULT_WEIGHT: 100, MAX_SCAN_DEPTH: 1000, METADATA_KEY: 'world_info',
        SORT_ORDER_KEY: 'world_info_sort_order', scan_state: { NONE: 0, INITIAL: 1, RECURSION: 2, MIN_ACTIVATIONS: 3 },
        world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 },
        wi_anchor_position: { before: 0, after: 1 },
        world_info_logic: { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 },
        world_info_insertion_strategy: { evenly: 0, character_first: 1, global_first: 2 },
        parseRegexFromString: (input: string) => {
            const match = input.match(/^\/([\w\W]+?)\/([gimsuy]*)$/);
            if (!match || match[1].match(/(^|[^\\])\//)) return null;
            try { return new RegExp(match[1].replace('\\/', '/'), match[2]); } catch { return null; }
        },
        loadWorldInfo: async (name: string) => name ? host.request('worldInfo.load', { name }) : undefined,
        get world_info() { return worldClone(worldState().settings.world_info); },
        get selected_world_info() { return [...worldState().selected]; },
        get world_names() { return [...worldState().names]; },
        getWorldInfoSettings: () => worldClone(worldState().settings),
        async updateWorldInfoList() {
            const names: string[] = await host.request('worldInfo.names', {});
            const state = worldState();
            const document = w.document;
            const editor = document?.getElementById('world_editor_select');
            const editorSelected = editor ? Array.from(editor.querySelectorAll('option')).filter((option: any) => option.selected).map((option: any) => option.textContent).join('') : '';
            state.names = names;
            for (const [id, selected] of [['world_info', (name: string) => state.selected.includes(name)], ['world_editor_select', (name: string) => editorSelected === name]] as const) {
                const select = document?.getElementById(id);
                if (!select) continue;
                for (const option of select.querySelectorAll('option')) if (option.getAttribute('value') !== '') option.remove();
                names.forEach((name, index) => {
                    const option = document.createElement('option');
                    option.value = String(index);
                    option.textContent = name;
                    option.selected = selected(name);
                    select.append(option);
                });
            }
            host.publish?.('/scripts/world-info.js', 'world_names', [...names]);
        },
        setWorldInfoButtonClass(chid: any, forceValue: any = undefined) {
            if (forceValue === undefined && chid === undefined) return;
            if (host.browserDataEnabled !== true || !quickReplyOwnerActive() || typeof w.jQuery !== 'function') return unsupported('setWorldInfoButtonClass (an active approved browser data context is required)');
            let enabled = forceValue;
            if (enabled === undefined) {
                const characters = host.getContext?.()?.characters;
                if (!Array.isArray(characters)) return unsupported('setWorldInfoButtonClass (authorized character catalog is not bound)');
                const world = characters[chid]?.data?.extensions?.world;
                enabled = Boolean(world && worldState().names.includes(world));
            }
            w.jQuery('#set_character_world, #world_button').toggleClass('world_set', enabled);
        },
        newWorldInfoEntryDefinition, newWorldInfoEntryTemplate,
        convertCharacterBook(characterBook: any) {
            const result = { entries: {} as Record<string, any>, originalData: characterBook };
            characterBook.entries.forEach((entry: any, index: number) => {
                if (entry.id === undefined) entry.id = index;
                const converted = {
                    ...newWorldInfoEntryTemplate, uid: entry.id, key: entry.keys, keysecondary: entry.secondary_keys || [],
                    comment: entry.comment || '', content: entry.content, constant: entry.constant || false,
                    selective: entry.selective || false, order: entry.insertion_order,
                    position: entry.extensions?.position ?? (entry.position === 'before_char' ? 0 : 1),
                    excludeRecursion: entry.extensions?.exclude_recursion ?? false, preventRecursion: entry.extensions?.prevent_recursion ?? false,
                    delayUntilRecursion: entry.extensions?.delay_until_recursion ?? false, disable: !entry.enabled, addMemo: !!entry.comment,
                    displayIndex: entry.extensions?.display_index ?? index, probability: entry.extensions?.probability ?? 100,
                    useProbability: entry.extensions?.useProbability ?? true, depth: entry.extensions?.depth ?? 4,
                    selectiveLogic: entry.extensions?.selectiveLogic ?? 0, outletName: entry.extensions?.outlet_name ?? '',
                    group: entry.extensions?.group ?? '', groupOverride: entry.extensions?.group_override ?? false,
                    groupWeight: entry.extensions?.group_weight ?? 100, scanDepth: entry.extensions?.scan_depth ?? null,
                    caseSensitive: entry.extensions?.case_sensitive ?? null, matchWholeWords: entry.extensions?.match_whole_words ?? null,
                    useGroupScoring: entry.extensions?.use_group_scoring ?? null, automationId: entry.extensions?.automation_id ?? '',
                    role: entry.extensions?.role ?? 0, vectorized: entry.extensions?.vectorized ?? false,
                    sticky: entry.extensions?.sticky ?? null, cooldown: entry.extensions?.cooldown ?? null, delay: entry.extensions?.delay ?? null,
                    matchPersonaDescription: entry.extensions?.match_persona_description ?? false,
                    matchCharacterDescription: entry.extensions?.match_character_description ?? false,
                    matchCharacterPersonality: entry.extensions?.match_character_personality ?? false,
                    matchCharacterDepthPrompt: entry.extensions?.match_character_depth_prompt ?? false,
                    matchScenario: entry.extensions?.match_scenario ?? false, matchCreatorNotes: entry.extensions?.match_creator_notes ?? false,
                    extensions: entry.extensions ?? {}, triggers: entry.extensions?.triggers || [], ignoreBudget: entry.extensions?.ignore_budget ?? false,
                };
                // Preserve source IDs/aliasing without invoking Object.prototype's
                // __proto__ setter on extension-provided data.
                Object.defineProperty(result.entries, entry.id, { value: converted, enumerable: true, configurable: true, writable: true });
            });
            return result;
        },
    };
    const worldSettingDefaults: Record<string, number | boolean> = {
        world_info_depth: 2, world_info_min_activations: 0, world_info_min_activations_depth_max: 0,
        world_info_include_names: true, world_info_recursive: false, world_info_case_sensitive: false,
        world_info_match_whole_words: false, world_info_use_group_scoring: false,
        world_info_character_strategy: 1, world_info_max_recursion_steps: 0,
        world_info_budget: 25, world_info_budget_cap: 0, world_info_overflow_alert: false,
    };
    for (const key of Object.keys(worldSettingDefaults)) Object.defineProperty(worldInfo, key, { enumerable: true, get: () => worldState().settings[key] ?? worldSettingDefaults[key] });
    for (const name of ['saveWorldInfo', 'deleteWorldInfo', 'createNewWorldInfo', 'getWorldInfoPrompt', 'getSortedEntries', 'checkWorldInfo']) worldInfo[name] = async () => unsupported(`${name} (native revision, reference or scan lifecycle is not bound)`);
    for (const name of ['setWorldInfoSettings', 'updateWorldInfoSettings', 'initWorldInfo']) worldInfo[name] = () => unsupported(`${name} (native World Info settings/UI lifecycle is not bound)`);
    Object.defineProperty(worldInfo, 'initialize', { value: async () => {
        const value = await host.request('worldInfo.snapshot', {});
        worldSnapshot = { ...value, settings: { ...worldSettingDefaults, ...value.settings } };
    } });
    type QuickReplyUiLink = { isVisible: boolean; set: { render(): HTMLElement } };
    type QuickReplyUiSettings = {
        isEnabled: boolean; isPopout: boolean; isCombined: boolean; showPopoutButton: boolean;
        config: { setList: QuickReplyUiLink[] }; chatConfig?: { setList: QuickReplyUiLink[] }; charConfig?: { setList: QuickReplyUiLink[] };
        save(): unknown;
    };
    class ButtonUi {
        settings: QuickReplyUiSettings;
        dom: HTMLElement | null = null;
        popoutDom: HTMLElement | null = null;
        private dragCleanup?: () => void;
        constructor(settings: QuickReplyUiSettings) { this.settings = settings; }
        private isActive() {
            return quickReplyOwnerActive();
        }
        private assertActive() {
            if (!this.isActive()) { this.unrender(); return unsupported('Quick Reply ButtonUi (owning browser realm stopped or changed)'); }
        }
        private canInteract(root: HTMLElement) {
            return this.isActive() && root.isConnected && (root === this.dom || root === this.popoutDom);
        }
        render() { this.assertActive(); return this.settings.isPopout ? this.renderPopout() : this.renderBar(); }
        unrender() {
            this.dragCleanup?.(); this.dragCleanup = undefined;
            this.dom?.remove(); this.dom = null; this.popoutDom?.remove(); this.popoutDom = null;
            quickReplyViews.delete(this);
        }
        show() {
            this.assertActive();
            if (!this.settings.isEnabled) return;
            if (this.settings.isPopout) {
                const root = this.renderPopout(); w.document.body.append(root);
                this.loadMovingState(root); this.installMoving(root);
            } else {
                const root = this.renderBar(), form = w.document.querySelector('#send_form');
                if (!form) return unsupported('Quick Reply ButtonUi (caller-owned #send_form mount is unavailable)');
                if (form.children.length) form.children[0]!.insertAdjacentElement('beforebegin', root);
                else form.append(root);
            }
        }
        hide() { this.unrender(); }
        refresh() { this.hide(); this.show(); }
        private changed() {
            this.assertActive();
            try {
                const result = this.settings.save();
                if (result !== null && typeof result === 'object' && 'then' in result && typeof result.then === 'function') void Promise.resolve(result).catch((error: unknown) => host.diagnostic?.(error));
            } catch (error) { host.diagnostic?.(error); }
        }
        private renderLinks(holder: HTMLElement) {
            [...this.settings.config.setList, ...(this.settings.chatConfig?.setList ?? []), ...(this.settings.charConfig?.setList ?? [])]
                .filter(link => link.isVisible).forEach(link => holder.append(link.set.render()));
        }
        private renderBar() {
            this.assertActive();
            if (this.dom) return this.dom;
            const root = w.document.createElement('div'); this.dom = root;
            quickReplyViews.add(this);
            root.id = 'qr--bar'; root.classList.add('flex-container', 'flexGap5');
            if (this.settings.showPopoutButton) {
                root.classList.add('popoutVisible');
                const popout = w.document.createElement('button'); popout.type = 'button'; popout.textContent = 'Open Quick Reply popout';
                popout.id = 'qr--popoutTrigger'; popout.classList.add('menu_button', 'fa-solid', 'fa-window-restore');
                popout.addEventListener('click', () => { if (!this.canInteract(root)) return; this.settings.isPopout = true; this.refresh(); this.changed(); }); root.append(popout);
            }
            let holder = root;
            if (this.settings.isCombined) { holder = w.document.createElement('div'); holder.classList.add('qr--buttons'); root.append(holder); }
            this.renderLinks(holder); this.assertActive(); return root;
        }
        private renderPopout() {
            this.assertActive();
            if (this.popoutDom) return this.popoutDom;
            const root = w.document.createElement('div'); this.popoutDom = root;
            quickReplyViews.add(this);
            root.id = 'qr--popout'; root.classList.add('qr--popout', 'draggable');
            root.style.position = 'fixed'; root.style.zIndex = '31'; root.style.maxWidth = '90vw'; root.style.maxHeight = '80vh'; root.style.overflow = 'auto';
            root.style.backgroundColor = 'Canvas'; root.style.color = 'CanvasText'; root.style.border = '1px solid currentColor'; root.style.padding = '0.5rem';
            root.style.boxSizing = 'border-box';
            const header = w.document.createElement('div'); header.classList.add('qr--header'); root.append(header);
            const controls = w.document.createElement('div'); controls.classList.add('qr--controls', 'panelControlBar', 'flex-container'); header.append(controls);
            controls.style.display = 'flex'; controls.style.gap = '0.5rem'; controls.style.justifyContent = 'space-between';
            const drag = w.document.createElement('button'); drag.type = 'button'; drag.textContent = 'Move Quick Reply'; drag.style.cursor = 'move';
            drag.id = 'qr--popoutheader'; drag.classList.add('fa-solid', 'fa-grip', 'drag-grabber', 'hoverglow'); controls.append(drag);
            const close = w.document.createElement('button'); close.type = 'button'; close.textContent = 'Close';
            close.id = 'qr--close'; close.classList.add('qr--close', 'fa-solid', 'fa-circle-xmark', 'hoverglow');
            close.setAttribute('aria-label', 'Close Quick Reply popout');
            const closePopout = () => { if (!this.canInteract(root)) return; this.settings.isPopout = false; this.refresh(); this.changed(); };
            close.addEventListener('click', closePopout);
            controls.append(close);
            const body = w.document.createElement('div'); body.classList.add('qr--body'); root.append(body);
            let holder = body;
            if (this.settings.isCombined) { holder = w.document.createElement('div'); holder.classList.add('qr--buttons'); body.append(holder); }
            this.renderLinks(holder); this.assertActive(); return root;
        }
        private movingUiEnabled() { return this.isActive() && typeof host.getAvatarSetting === 'function' && !host.isMobile?.() && host.getAvatarSetting('movingUI') === true; }
        private movingState(): Record<string, unknown> | undefined {
            if (!this.movingUiEnabled()) return;
            const state = host.getAvatarSetting('movingUIState');
            if (state === null || typeof state !== 'object' || Array.isArray(state)) return;
            const saved = (state as Record<string, unknown>)['qr--popout'];
            return saved !== null && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : undefined;
        }
        private loadMovingState(root: HTMLElement) {
            if (!this.movingUiEnabled()) return;
            const saved = this.movingState();
            if (!saved) { root.style.top = '12vh'; root.style.left = '12vw'; return; }
            for (const key of ['top', 'left', 'right', 'bottom', 'margin', 'width', 'height']) if (Object.hasOwn(saved, key)) root.style.setProperty(key, typeof saved[key] === 'number' ? `${saved[key]}px` : String(saved[key]));
        }
        private installMoving(root: HTMLElement) {
            this.dragCleanup?.(); this.dragCleanup = undefined;
            if (!this.movingUiEnabled() || typeof host.saveAvatarGeometry !== 'function') return;
            const header = root.querySelector<HTMLElement>('#qr--popoutheader');
            if (!header) return;
            root.style.resize = 'both'; root.style.minWidth = '50px'; root.style.minHeight = '50px';
            let stopGesture = () => {};
            const begin = (event: MouseEvent) => {
                if (event.button !== 0 || !this.movingUiEnabled() || !root.isConnected) return;
                const rect = root.getBoundingClientRect();
                const type = event.target && header.contains(event.target as Node) ? 'drag'
                    : event.clientX > rect.right - 16 && event.clientY > rect.bottom - 16 ? 'resize' : null;
                if (!type) return;
                stopGesture();
                let x = event.clientX, y = event.clientY, left = rect.left, top = rect.top, width = rect.width, height = rect.height;
                root.style.left = `${left}px`; root.style.top = `${top}px`; root.style.right = 'auto'; root.style.bottom = 'auto'; root.style.margin = 'unset';
                const maxWidth = Math.max(50, Math.min(w.innerWidth * 0.9, w.innerWidth - left - 1));
                const maxHeight = Math.max(50, Math.min(w.innerHeight * 0.8, w.innerHeight - top - 1));
                if (type === 'drag') event.preventDefault();
                else { root.style.maxWidth = `${maxWidth}px`; root.style.maxHeight = `${maxHeight}px`; }
                const resize = () => {
                    if (type !== 'resize' || !root.isConnected || !this.movingUiEnabled()) return;
                    const current = root.getBoundingClientRect();
                    const nextWidth = Math.min(maxWidth, Math.max(50, current.width)), nextHeight = Math.min(maxHeight, Math.max(50, current.height));
                    if (current.width !== nextWidth) root.style.width = `${nextWidth}px`;
                    if (current.height !== nextHeight) root.style.height = `${nextHeight}px`;
                    if (width !== nextWidth || height !== nextHeight) {
                        width = nextWidth; height = nextHeight;
                        void Promise.resolve(host.eventSource?.emit('resizeUI', root.id)).catch((error: unknown) => host.diagnostic?.(error));
                    }
                };
                const observer = type === 'resize' ? new w.MutationObserver(resize) : undefined;
                observer?.observe(root, { attributes: true, attributeFilter: ['style'] });
                const move = (next: MouseEvent) => {
                    if (type !== 'drag' || !root.isConnected || !this.movingUiEnabled()) return;
                    next.preventDefault();
                    left = Math.min(Math.max(0, left + next.clientX - x), Math.max(0, w.innerWidth - rect.width - 1));
                    top = Math.min(Math.max(0, top + next.clientY - y), Math.max(0, w.innerHeight - rect.height - 1));
                    x = next.clientX; y = next.clientY; root.style.left = `${left}px`; root.style.top = `${top}px`;
                    root.setAttribute('data-dragged', 'true');
                };
                const end = () => {
                    resize(); stopGesture(); root.setAttribute('data-dragged', 'false');
                    if (root.isConnected && this.movingUiEnabled()) void host.saveAvatarGeometry('qr--popout', {
                        top, left, right: 'auto', bottom: 'auto', margin: 'unset', ...(type === 'resize' ? { width, height } : {}),
                    }).catch((error: unknown) => host.diagnostic?.(error));
                };
                w.document.addEventListener('mousemove', move); w.document.addEventListener('mouseup', end);
                stopGesture = () => { observer?.disconnect(); w.document.removeEventListener('mousemove', move); w.document.removeEventListener('mouseup', end); };
            };
            root.addEventListener('mousedown', begin);
            this.dragCleanup = () => { stopGesture(); root.removeEventListener('mousedown', begin); root.style.resize = 'none'; };
        }
    }
    return {
        '/scripts/action-loader.js': { loader, ActionLoaderHandle, ActionLoaderToastMode, showActionLoader, hideActionLoader,
            getActiveLoaderHandles, getLoaderHandleById, createDefaultLoaderOverlay },
        '/scripts/loader.js': { showLoader, hideLoader },
        '/scripts/macros.js': macros,
        '/scripts/user.js': user,
        '/scripts/group-chats.js': groupModule,
        '/scripts/authors-note.js': authorsNote,
        '/scripts/constants.js': constants,
        '/scripts/RossAscends-mods.js': ross,
        '/scripts/power-user.js': {
            persona_description_positions,
            MAX_CONTEXT_DEFAULT: 8192, MAX_RESPONSE_DEFAULT: 2048,
            chat_styles: { DEFAULT: 0, BUBBLES: 1, DOCUMENT: 2 },
            send_on_enter_options: { DISABLED: -1, AUTO: 0, ENABLED: 1 },
            power_user: new Proxy({}, {
                get: (_target, name) => {
                    if (isEditorSetting(name)) return readMessageEditSetting(name);
                    if (name === 'send_on_enter') return readSendOnEnter();
                    if (name === 'chat_display' && typeof host.getChatDisplaySetting === 'function') return host.getChatDisplaySetting();
                    if (name === 'message_token_count_enabled') return readMessageTokenCountEnabled();
                    if (name === 'timestamp_model_icon') return readTimestampModelIconEnabled();
                    if (name === 'auto_scroll_chat_to_bottom' || name === 'waifuMode') return readChatScrollSetting(name);
                    if (name === 'media_display') return readMediaDisplay();
                    if (typeof name === 'string' && avatarSettingKeys.includes(name)) return readAvatarSetting(name);
                    if (name === 'chat_truncation' && Number.isSafeInteger(w.__extensionChatLimit) && w.__extensionChatLimit > 0) return w.__extensionChatLimit;
                    if (name === 'reasoning' || name === 'trim_spaces') return readReasoningSetting(name === 'reasoning' ? 'reasoning' : 'trimSpaces');
                    if (typeof name === 'string' && personaSettingKeys.includes(name)) {
                        if (host.sourcePersonas !== true || !personaSettings) return unsupported(`power_user.${name} (Persona settings are not loaded or authorized)`);
                        return personaSettings[name];
                    }
                    return unsupported(`power_user.${String(name)}`);
                },
                ownKeys: () => {
                    const sendOnEnter = typeof host.getSendOnEnter === 'function' ? readSendOnEnter() : undefined;
                    const messageTokenCount = typeof host.getMessageTokenCountEnabled === 'function' ? readMessageTokenCountEnabled() : undefined;
                    const timestampModelIcon = typeof host.getTimestampModelIconEnabled === 'function' ? readTimestampModelIconEnabled() : undefined;
                    const scrollSettings = typeof host.getChatScrollSetting === 'function';
                    if (scrollSettings) { readChatScrollSetting('auto_scroll_chat_to_bottom'); readChatScrollSetting('waifuMode'); }
                    const mediaDisplay = typeof host.getMediaDisplaySetting === 'function' ? readMediaDisplay() : undefined;
                    const chatDisplay = typeof host.getChatDisplaySetting === 'function' ? host.getChatDisplaySetting() : undefined;
                    const editor = typeof host.getMessageEditSettings === 'function';
                    if (editor) readMessageEditSetting('auto_save_msg_edits');
                    const avatarSettings = typeof host.getAvatarSetting === 'function';
                    if (avatarSettings) readAvatarSetting('movingUI');
                    if ((host.sourcePersonas !== true || !personaSettings) && typeof host.getSendOnEnter !== 'function' && messageTokenCount === undefined && timestampModelIcon === undefined && !scrollSettings && mediaDisplay === undefined && chatDisplay === undefined && !editor && !avatarSettings && !reasoningSettings?.reasoning && reasoningSettings?.trimSpaces === undefined) return unsupported('power_user enumeration (Persona settings are not loaded or authorized)');
                    return [
                        ...(host.sourcePersonas === true && personaSettings ? personaSettingKeys : []),
                        ...(avatarSettings ? avatarSettingKeys : []),
                        ...(sendOnEnter !== undefined ? ['send_on_enter'] : []),
                        ...(messageTokenCount !== undefined ? ['message_token_count_enabled'] : []),
                        ...(timestampModelIcon !== undefined ? ['timestamp_model_icon'] : []),
                        ...(scrollSettings ? ['auto_scroll_chat_to_bottom', 'waifuMode'] : []),
                        ...(mediaDisplay !== undefined ? ['media_display'] : []),
                        ...(editor ? editorKeys : []),
                        ...(chatDisplay !== undefined ? ['chat_display'] : []),
                        ...(reasoningSettings?.reasoning ? ['reasoning'] : []),
                        ...(!editor && reasoningSettings?.trimSpaces !== undefined ? ['trim_spaces'] : []),
                        ...(Number.isSafeInteger(w.__extensionChatLimit) && w.__extensionChatLimit > 0 ? ['chat_truncation'] : []),
                    ];
                },
                getOwnPropertyDescriptor: (_target, name) => {
                    if (isEditorSetting(name)) {
                        readMessageEditSetting(name);
                        return { enumerable: true, configurable: true, get: () => readMessageEditSetting(name) };
                    }
                    if (name === 'send_on_enter') {
                        if (readSendOnEnter() === undefined) return undefined;
                        return { enumerable: true, configurable: true, get: readSendOnEnter };
                    }
                    if (name === 'message_token_count_enabled') {
                        readMessageTokenCountEnabled();
                        return { enumerable: true, configurable: true, get: readMessageTokenCountEnabled };
                    }
                    if (name === 'timestamp_model_icon') {
                        readTimestampModelIconEnabled();
                        return { enumerable: true, configurable: true, get: readTimestampModelIconEnabled };
                    }
                    if (name === 'auto_scroll_chat_to_bottom' || name === 'waifuMode') {
                        readChatScrollSetting(name);
                        return { enumerable: true, configurable: true, get: () => readChatScrollSetting(name) };
                    }
                    if (name === 'media_display') {
                        readMediaDisplay();
                        return { enumerable: true, configurable: true, get: readMediaDisplay };
                    }
                    if (typeof name === 'string' && avatarSettingKeys.includes(name)) {
                        readAvatarSetting(name);
                        return { enumerable: true, configurable: true, get: () => readAvatarSetting(name) };
                    }
                    if (name === 'reasoning' || name === 'trim_spaces') return { enumerable: true, configurable: true, get: () => readReasoningSetting(name === 'reasoning' ? 'reasoning' : 'trimSpaces') };
                    if (typeof name === 'string' && personaSettingKeys.includes(name)) {
                        if (host.sourcePersonas !== true || !personaSettings) return unsupported(`power_user.${name} (Persona settings are not loaded or authorized)`);
                        return { enumerable: true, configurable: true, get: () => personaSettings![name] };
                    }
                    if (name === 'chat_truncation' && Number.isSafeInteger(w.__extensionChatLimit) && w.__extensionChatLimit > 0) return { enumerable: true, configurable: true, get: () => w.__extensionChatLimit };
                    if (name === 'chat_display' && typeof host.getChatDisplaySetting === 'function') return { enumerable: true, configurable: true, get: () => host.getChatDisplaySetting() };
                    return undefined;
                },
                has: (_target, name) => {
                    if (isEditorSetting(name)) { readMessageEditSetting(name); return true; }
                    if (name === 'send_on_enter') return readSendOnEnter() !== undefined;
                    if (name === 'chat_display') return typeof host.getChatDisplaySetting === 'function';
                    if (name === 'message_token_count_enabled') { readMessageTokenCountEnabled(); return true; }
                    if (name === 'timestamp_model_icon') { readTimestampModelIconEnabled(); return true; }
                    if (name === 'auto_scroll_chat_to_bottom' || name === 'waifuMode') { readChatScrollSetting(name); return true; }
                    if (name === 'media_display') { readMediaDisplay(); return true; }
                    if (typeof name === 'string' && avatarSettingKeys.includes(name)) { readAvatarSetting(name); return true; }
                    if (name === 'reasoning' || name === 'trim_spaces') return readReasoningSetting(name === 'reasoning' ? 'reasoning' : 'trimSpaces') !== undefined;
                    if (typeof name === 'string' && personaSettingKeys.includes(name)) {
                        if (host.sourcePersonas !== true || !personaSettings) return unsupported(`power_user.${name} (Persona settings are not loaded or authorized)`);
                        return true;
                    }
                    return name === 'chat_truncation' && Number.isSafeInteger(w.__extensionChatLimit) && w.__extensionChatLimit > 0;
                },
                set: (_target, name) => unsupported(`power_user.${String(name)} write`),
                deleteProperty: (_target, name) => unsupported(`power_user.${String(name)} write`),
                defineProperty: (_target, name) => unsupported(`power_user.${String(name)} write`),
                setPrototypeOf: () => unsupported('power_user prototype write'),
                preventExtensions: () => unsupported('power_user extensibility write'),
            }),
        },
        '/scripts/personas.js': personas,
        '/scripts/tags.js': {
            ...Object.fromEntries(['applyCharacterTagsToMessageDivs', 'getTagsList', 'sortTags', 'compareTagsForSort', 'getTagKeyForEntity', 'getTagKeyForEntityElement']
                .map(name => [name, (..._args: any[]) => unsupported(`${name} (approved browser data access is not bound)`)])),
            searchCharByName,
        },
        '/scripts/tool-calling.js': { get ToolManager() { return host.getToolManager ? host.getToolManager() : unsupported('ToolManager (source browser context is not bound)'); } },
        '/scripts/reasoning.js': reasoning,
        '/scripts/tokenizers.js': {
            CHARACTERS_PER_TOKEN_RATIO, BYTES_PER_TOKEN: CHARACTERS_PER_TOKEN_RATIO,
            guesstimate, getTokenCount, getTokenCountAsync,
            getTokenizerModel: () => typeof host.getTokenizerModel === 'function' ? host.getTokenizerModel() : unsupported('getTokenizerModel (approved browser snapshot is not bound)'),
        },
        '/scripts/PromptManager.js': { Prompt, PromptCollection, INJECTION_POSITION: { RELATIVE: 0, ABSOLUTE: 1 } },
        '/scripts/extensions/quick-reply/src/AutoExecuteHandler.js': { AutoExecuteHandler },
        '/scripts/extensions/quick-reply/src/ui/ButtonUi.js': { ButtonUi },
        '/scripts/extensions/quick-reply/src/ui/ctx/ContextMenu.js': { ContextMenu },
        '/scripts/extensions/quick-reply/src/ui/ctx/MenuItem.js': { MenuItem },
        '/scripts/extensions/quick-reply/src/ui/ctx/MenuHeader.js': { MenuHeader },
        '/scripts/extensions/quick-reply/src/ui/ctx/SubMenu.js': { SubMenu },
        '/scripts/slash-commands/AbstractEventTarget.js': { AbstractEventTarget },
        '/scripts/slash-commands/SlashCommandAbortController.js': { SlashCommandAbortController, SlashCommandAbortSignal },
        '/scripts/slash-commands/SlashCommandBreakController.js': { SlashCommandBreakController },
        '/scripts/slash-commands/SlashCommandDebugController.js': { SlashCommandDebugController },
        '/scripts/slash-commands/SlashCommandClosureResult.js': { SlashCommandClosureResult },
        '/scripts/slash-commands/SlashCommandExecutor.js': { SlashCommandExecutor },
        '/scripts/slash-commands/SlashCommandBreakPoint.js': { SlashCommandBreakPoint },
        '/scripts/slash-commands/SlashCommandNamedArgumentAssignment.js': { SlashCommandNamedArgumentAssignment },
        '/scripts/slash-commands/SlashCommandUnnamedArgumentAssignment.js': { SlashCommandUnnamedArgumentAssignment },
        '/scripts/slash-commands/SlashCommandScope.js': { SlashCommandScope, SlashCommandScopeVariableExistsError, SlashCommandScopeVariableNotFoundError },
        '/scripts/slash-commands/SlashCommandParserError.js': { SlashCommandParserError },
        '/scripts/slash-commands/SlashCommandExecutionError.js': { SlashCommandExecutionError },
        '/scripts/slash-commands/SlashCommand.js': { SlashCommand },
        '/scripts/slash-commands/SlashCommandArgument.js': { SlashCommandArgument, SlashCommandNamedArgument, ARGUMENT_TYPE },
        '/scripts/slash-commands/SlashCommandEnumValue.js': { SlashCommandEnumValue, enumTypes },
        '/scripts/slash-commands/SlashCommandCommonEnumsProvider.js': commonEnumsModule,
        '/scripts/slash-commands/SlashCommandParser.js': { SlashCommandParser, PARSER_FLAG: { STRICT_ESCAPING: 1, REPLACE_GETVAR: 2 } },
        '/scripts/slash-commands/SlashCommandBrowser.js': { SlashCommandBrowser },
        '/scripts/slash-commands.js': slashCommands,
        '/scripts/sse-stream.js': { default: EventSourceStream, getEventSourceStream: () => new EventSourceStream() },
        '/scripts/world-info.js': worldInfo,
    };
}
