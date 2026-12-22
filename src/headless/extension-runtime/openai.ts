// Source-derived pure interfaces from STOriginal/public/scripts/openai.js.
// Serialized into the opaque frame; keep dependencies and state inside here.
export function installExtensionOpenAI(_w: any, host: any, restoreMessages?: typeof import('../prompt-messages.js').restorePromptMessages) {
    const { unsupported } = host;
    const blocked = (name: string) => (..._args: any[]) => unsupported(name);
    const sources = {
        OPENAI: 'openai', CLAUDE: 'claude', OPENROUTER: 'openrouter', AI21: 'ai21', MAKERSUITE: 'makersuite', VERTEXAI: 'vertexai',
        MISTRALAI: 'mistralai', CUSTOM: 'custom', COHERE: 'cohere', PERPLEXITY: 'perplexity', GROQ: 'groq', ELECTRONHUB: 'electronhub',
        CHUTES: 'chutes', NANOGPT: 'nanogpt', DEEPSEEK: 'deepseek', AIMLAPI: 'aimlapi', XAI: 'xai', POLLINATIONS: 'pollinations',
        MOONSHOT: 'moonshot', FIREWORKS: 'fireworks', COMETAPI: 'cometapi', AZURE_OPENAI: 'azure_openai', ZAI: 'zai',
        SILICONFLOW: 'siliconflow', WORKERS_AI: 'workers_ai', MINIMAX: 'minimax',
    };
    const modelFields: Record<string, string> = Object.fromEntries(Object.values(sources).map(source => [source, `${source}_model`]));
    modelFields.makersuite = 'google_model';
    let settings: Record<string, any> | undefined;
    let extensionDraft: Record<string, any> | undefined;
    let presetApplicationPromise: Promise<void> = Promise.resolve();
    const requireSettings = () => {
        if (!settings) return unsupported('openai settings (safe settings snapshot is not loaded)');
        return settings;
    };
    const readOnly = (target: any, label: string) => new Proxy(target, {
        get(object, key) {
            // Lodash and Vue inspect ordinary object metadata while cloning
            // the context into a child window. These reads are not API calls.
            if (typeof key === 'symbol' || ['length', 'constructor', '__proto__'].includes(key)) return Reflect.get(object, key);
            if (Object.hasOwn(object, key)) return object[key];
            return unsupported(`${label}.${key}`);
        },
        set: (_object, key) => unsupported(`${label}.${String(key)} write`),
        defineProperty: (_object, key) => unsupported(`${label}.${String(key)} define`),
        deleteProperty: (_object, key) => unsupported(`${label}.${String(key)} delete`),
        setPrototypeOf: () => unsupported(`${label} prototype write`),
        preventExtensions: () => unsupported(`${label} preventExtensions`),
    });
    // Safe active-preset fields only; no provider URLs, credentials or headers.
    const settingsTarget = Object.create(null);
    const presetFields = 'n stream_openai temp_openai freq_pen_openai pres_pen_openai top_p_openai repetition_penalty_openai min_p_openai top_k_openai top_a_openai seed squash_system_messages reasoning_effort request_images request_image_resolution request_image_aspect_ratio function_calling tool_call_recurse_limit enable_web_search image_inlining inline_image_quality video_inlining names_behavior wrap_in_quotes prompts prompt_order'.split(' ');
    for (const key of ['preset_settings_openai', 'chat_completion_source', 'show_thoughts', 'openai_max_context', 'openai_max_tokens', ...Object.values(modelFields), ...presetFields]) Object.defineProperty(settingsTarget, key, { enumerable: true, get: () => requireSettings()[key] });
    // Source watchers stage extensions locally before an explicit revision-bound save.
    // Keep this draft detached: neither local mutations nor saveSettings persist it.
    Object.defineProperty(settingsTarget, 'extensions', { enumerable: true, get: () => { requireSettings(); return extensionDraft; } });
    const oai_settings = readOnly(settingsTarget, 'oai_settings');
    const getChatCompletionModel = (explicit: any = null) => {
        const value = explicit ?? requireSettings();
        const source = value.chat_completion_source;
        const field = Object.hasOwn(modelFields, source) ? modelFields[source] : undefined;
        if (!field) return '';
        const model = value[field];
        return source === 'openrouter' && model === 'OR_Website' ? null : model;
    };
    class TokenHandler {
        counts: Record<string, number> = { start_chat: 0, prompt: 0, bias: 0, nudge: 0, jailbreak: 0, impersonate: 0, examples: 0, conversation: 0 };
        constructor(public countTokenAsyncFn: (messages: any, full?: boolean) => Promise<number>) {}
        getCounts() { return this.counts; }
        resetCounts() { Object.keys(this.counts).forEach(key => this.counts[key] = 0); }
        setCounts(counts: Record<string, number>) { this.counts = counts; }
        uncount(value: number, type: string) { this.counts[type] -= value; }
        async countAsync(messages: any, full?: boolean, type?: string) {
            const count = await this.countTokenAsyncFn(messages, full);
            this.counts[String(type)] += count;
            return count;
        }
        getTokensForIdentifier(identifier: string) { return this.counts[identifier] ?? 0; }
        getTotal() { return Object.values(this.counts).reduce((sum, count) => sum + (isNaN(count) ? 0 : count), 0); }
        log() { console.table({ ...this.counts, total: this.getTotal() }); }
    }
    // Explicit approximation shared with tokenizers.js; never used by native
    // generation or reported as provider usage. No tokenization service is called.
    const tokenHandler = new TokenHandler(async message => host.countText(JSON.stringify(message)));
    class IdentifierNotFoundError extends Error {
        constructor(identifier: string) { super(`Identifier ${identifier} not found.`); this.name = 'IdentifierNotFoundError'; }
    }
    class TokenBudgetExceededError extends Error {
        constructor(identifier = '') { super(`Token budged exceeded. Message: ${identifier}`); this.name = 'TokenBudgetExceeded'; }
    }
    class Message {
        static tokensPerImage = 85;
        tokens = 0;
        name?: string;
        tool_call = null;
        tool_calls?: any[];
        signature: string | null = null;
        reasoning: string | null = null;
        constructor(public role: string, public content: any, public identifier: string) { this.role ||= 'system'; }
        static async createAsync(role: string, content: any, identifier: string) {
            const message = new Message(role, content, identifier);
            if (typeof content === 'string' && content.length) message.tokens = await tokenHandler.countAsync({ role: message.role, content });
            return message;
        }
        static fromPromptAsync(prompt: any) { return Message.createAsync(prompt.role, prompt.content, prompt.identifier); }
        async setToolCalls(invocations: any[], includeSignature: boolean, includeReasoning = false) {
            this.tool_calls = invocations.map(i => ({ id: i.id, type: 'function', function: { arguments: i.parameters, name: i.name }, ...(includeSignature && i.signature ? { signature: i.signature } : {}) }));
            const reasoning = invocations.find(i => typeof i.reasoning === 'string' && i.reasoning.length > 0)?.reasoning || null;
            this.reasoning = includeReasoning ? reasoning : null;
            this.tokens = await tokenHandler.countAsync({ role: this.role, tool_calls: JSON.stringify(this.tool_calls), ...(this.reasoning ? { reasoning: this.reasoning } : {}) });
        }
        async setName(name: string) {
            this.name = name;
            this.tokens = await tokenHandler.countAsync({ role: this.role, content: this.content, name });
        }
        ensureContentIsArray() {
            if (!Array.isArray(this.content)) this.content = typeof this.content === 'string' ? [{ type: 'text', text: this.content }] : [];
            return this.content;
        }
        async addImage(image: string) {
            this.content = this.ensureContentIsArray();
            if (!host.isDataURL(image)) {
                try {
                    const response = await _w.fetch(image, { method: 'GET', cache: 'force-cache' });
                    if (!response.ok) throw new Error('Failed to fetch image');
                    image = await host.getBase64Async(await response.blob());
                } catch (error) {
                    _w.console.error('Image adding skipped', error);
                    return;
                }
            }
            image = await this.compressImage(image);
            const quality = oai_settings.inline_image_quality || 'auto';
            this.content.push({ type: 'image_url', image_url: { url: image, detail: quality } });
            try {
                const tokens = await this.getImageTokenCost(image, quality);
                this.tokens += tokens;
            } catch (error) {
                this.tokens += Message.tokensPerImage;
                _w.console.error('Failed to get image token cost', error);
            }
        }
        async addVideo(video: string) {
            this.content = this.ensureContentIsArray();
            if (!host.isDataURL(video)) {
                try {
                    const response = await _w.fetch(video, { method: 'GET', cache: 'force-cache' });
                    if (!response.ok) throw new Error('Failed to fetch video');
                    video = await host.getBase64Async(await response.blob());
                } catch (error) {
                    _w.console.error('Video adding skipped', error);
                    return;
                }
            }
            const quality = oai_settings.inline_image_quality || 'auto';
            this.content.push({ type: 'video_url', video_url: { url: video, detail: quality } });
            try {
                const duration = await host.getVideoDurationFromDataURL(video);
                this.tokens += 263 * Math.ceil(duration);
            } catch (error) {
                this.tokens += 263 * 40;
                _w.console.error('Failed to get video token cost', error);
            }
        }
        async addAudio(audio: string) {
            this.content = this.ensureContentIsArray();
            if (!host.isDataURL(audio)) {
                try {
                    const response = await _w.fetch(audio, { method: 'GET', cache: 'force-cache' });
                    if (!response.ok) throw new Error('Failed to fetch audio');
                    audio = await host.getBase64Async(await response.blob());
                } catch (error) {
                    _w.console.error('Audio adding skipped', error);
                    return;
                }
            }
            this.content.push({ type: 'audio_url', audio_url: { url: audio } });
            try {
                const duration = await host.getAudioDurationFromDataURL(audio);
                this.tokens += 32 * Math.ceil(duration);
            } catch (error) {
                this.tokens += 32 * 300;
                _w.console.error('Failed to get audio token cost', error);
            }
        }
        async compressImage(image: string) {
            const compressionSources = [sources.OPENROUTER, sources.MAKERSUITE, sources.MISTRALAI, sources.VERTEXAI];
            const dataSize = image.length * 0.75;
            const mimeType = image?.split(';')?.[0]?.split(':')?.[1];
            if (compressionSources.includes(requireSettings().chat_completion_source) && dataSize > 2 * 1024 * 1024) {
                return await host.createThumbnail(image, 2048, 2048);
            }
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) return await host.createThumbnail(image, null, null);
            return image;
        }
        async getImageTokenCost(image: string, quality: string) {
            if (quality === 'low') return Message.tokensPerImage;
            const size = await host.getImageSizeFromDataURL(image);
            if (quality === 'auto' && size.width <= 512 && size.height <= 512) return Message.tokensPerImage;
            // Match the source's successive shortest-side scales and rounding,
            // not the different longest-side algorithm described by its comment.
            const scale = 2048 / Math.min(size.width, size.height);
            const scaledWidth = Math.round(size.width * scale);
            const scaledHeight = Math.round(size.height * scale);
            const finalScale = 768 / Math.min(scaledWidth, scaledHeight);
            const finalWidth = Math.round(scaledWidth * finalScale);
            const finalHeight = Math.round(scaledHeight * finalScale);
            return Math.ceil(finalWidth / 512) * Math.ceil(finalHeight / 512) * 170 + 85;
        }
        getTokens() { return this.tokens; }
    }
    const asChatMessage = (message: Message) => ({
        role: message.role, content: message.content,
        ...(message.name && { name: message.name }), ...(message.tool_calls && { tool_calls: message.tool_calls }),
        ...(message.role === 'tool' && { tool_call_id: message.identifier }),
        ...(message.signature && { signature: message.signature }), ...(message.reasoning && { reasoning: message.reasoning }),
    });
    class MessageCollection {
        collection: (Message | MessageCollection)[] = [];
        constructor(public identifier: string, ...items: (Message | MessageCollection)[]) {
            for (const item of items) if (!(item instanceof Message || item instanceof MessageCollection)) throw Error('Only Message and MessageCollection instances can be added to MessageCollection');
            this.collection.push(...items);
        }
        // Upstream getChat is intentionally shallow; flatten is a separate method.
        getChat() { return this.collection.filter((message: any) => message.content || message.tool_calls).map(message => asChatMessage(message as Message)); }
        getCollection() { return this.collection; }
        add(item: Message | MessageCollection) { this.collection.push(item); }
        getItemByIdentifier(identifier: string) { return this.collection.find(item => item?.identifier === identifier); }
        hasItemWithIdentifier(identifier: string) { return this.collection.some(item => item.identifier === identifier); }
        getTokens(): number { return this.collection.reduce((tokens, message) => tokens + message.getTokens(), 0); }
        flatten(): Message[] { return this.collection.reduce<Message[]>((all, message) => { all.push(...(message instanceof MessageCollection ? message.flatten() : [message])); return all; }, []); }
    }
    let packed: { messages: MessageCollection; chatId: string; groupId?: string; characterId?: number } | undefined;
    class ChatCompletion {
        tokenBudget = 0;
        messages = new MessageCollection('root');
        loggingEnabled = false;
        overriddenPrompts: string[] = [];
        getMessages() { return this.messages; }
        setTokenBudget(context: number, response: number) { this.tokenBudget = context - response; }
        add(collection: MessageCollection, position: number | null = null) {
            this.validateMessageCollection(collection); this.checkTokenBudget(collection, collection.identifier);
            if (position !== null && position !== -1) this.messages.collection[position] = collection;
            else this.messages.collection.push(collection);
            this.decreaseTokenBudgetBy(collection.getTokens());
            return this;
        }
        insertAtStart(message: Message, identifier: string) { this.insert(message, identifier, 'start'); }
        insertAtEnd(message: Message, identifier: string) { this.insert(message, identifier, 'end'); }
        insert(message: Message, identifier: string, position: string | number = 'end') {
            this.validateMessage(message); this.checkTokenBudget(message, message.identifier);
            const target = this.messages.collection[this.findMessageIndex(identifier)] as MessageCollection;
            if (message.content || message.tool_calls) {
                if (position === 'start') target.collection.unshift(message);
                else if (position === 'end') target.collection.push(message);
                else if (typeof position === 'number') target.collection.splice(position, 0, message);
                this.decreaseTokenBudgetBy(message.getTokens());
            }
        }
        removeLastFrom(identifier: string) {
            const message = (this.messages.collection[this.findMessageIndex(identifier)] as MessageCollection).collection.pop();
            if (message) this.increaseTokenBudgetBy(message.getTokens());
        }
        canAfford(message: Message | MessageCollection) { return this.tokenBudget - message.getTokens() >= 0; }
        canAffordAll(messages: Message[]) { return this.tokenBudget - messages.reduce((sum, message) => sum + message.getTokens(), 0) >= 0; }
        has(identifier: string) { return this.messages.hasItemWithIdentifier(identifier); }
        getTotalTokenCount() { return this.messages.getTokens(); }
        getChat() {
            const chat: any[] = [];
            for (const item of this.messages.collection) {
                if (item instanceof MessageCollection) chat.push(...item.getChat());
                else if (item instanceof Message && (item.content || item.tool_calls)) chat.push(asChatMessage(item));
            }
            return chat;
        }
        log(output: string) { if (this.loggingEnabled) console.log('[ChatCompletion] ' + output); }
        enableLogging() { this.loggingEnabled = true; }
        disableLogging() { this.loggingEnabled = false; }
        validateMessageCollection(collection: any) { if (!(collection instanceof MessageCollection)) throw Error('Argument must be an instance of MessageCollection'); }
        validateMessage(message: any) { if (!(message instanceof Message)) throw Error('Argument must be an instance of Message'); }
        checkTokenBudget(message: Message | MessageCollection, identifier: string) { if (!this.canAfford(message)) throw new TokenBudgetExceededError(identifier); }
        reserveBudget(message: Message | MessageCollection | number) { this.decreaseTokenBudgetBy(typeof message === 'number' ? message : message.getTokens()); }
        freeBudget(message: Message | MessageCollection) { this.increaseTokenBudgetBy(message.getTokens()); }
        increaseTokenBudgetBy(tokens: number) { this.tokenBudget += tokens; }
        decreaseTokenBudgetBy(tokens: number) { this.tokenBudget -= tokens; }
        findMessageIndex(identifier: string) {
            const index = this.messages.collection.findIndex(item => item?.identifier === identifier);
            if (index < 0) throw new IdentifierNotFoundError(identifier);
            return index;
        }
        setOverriddenPrompts(list: string[]) { this.overriddenPrompts = list; }
        getOverriddenPrompts() { return this.overriddenPrompts ?? []; }
        async squashSystemMessages() {
            const shouldSquash = (message: Message) => !['newMainChat', 'newChat', 'groupNudge'].includes(message.identifier) && message.role === 'system' && !message.name;
            this.messages.collection = this.messages.flatten();
            const squashed: Message[] = [];
            let last: Message | undefined;
            for (const message of this.messages.collection as Message[]) {
                if (message.role === 'system' && !message.content) continue;
                if (shouldSquash(message) && last && shouldSquash(last)) {
                    last.content += '\n' + message.content;
                    last.tokens = await tokenHandler.countAsync({ role: last.role, content: last.content });
                } else { squashed.push(message); last = message; }
            }
            this.messages.collection = squashed;
        }
    }
    function promptOwner(operation: string) {
        if (typeof host.getPromptContext !== 'function') return unsupported(`promptManager.${operation} (approved browser macro context is not bound)`);
        const owner = host.getPromptContext();
        return { owner, checkOwner: () => { if (host.getPromptContext() !== owner) throw Error('Prompt Manager browser conversation changed during preparation.'); } };
    }
    function promptOptions(owner: any, original?: unknown) {
        let options: Record<string, string> | undefined = typeof original === 'string' ? { original } : undefined;
        const members = owner.groupMembers;
        if (members?.length) (options ??= {}).groupOverride = members.map((member: string) => member && member.substring(0, member.lastIndexOf('.'))).join(', ');
        return options;
    }
    function prepareOwnedPrompt(prompt: any, options: Record<string, string> | undefined, checkOwner: () => void) {
        const { Prompt } = host.getPromptClasses();
        const prepared = new Prompt(prompt);
        checkOwner();
        const content = prompt.content;
        checkOwner();
        prepared.content = content ? options ? host.substituteParams(content, options) : host.substituteParams(content) : '';
        checkOwner();
        return prepared;
    }
    function preparePrompt(prompt: any, original?: unknown) {
        const { owner, checkOwner } = promptOwner('preparePrompt');
        return prepareOwnedPrompt(prompt, promptOptions(owner, original), checkOwner);
    }
    function queryPrompts<T>(operation: string, query: (configuration: any) => T): T {
        const { checkOwner } = promptOwner(operation);
        const result = query(requireSettings());
        checkOwner();
        return result;
    }
    const promptById = (configuration: any, identifier: unknown) => configuration.prompts?.find((item: any) => item && item.identifier === identifier) ?? null;
    const promptOrder = (configuration: any, character: any) => !character ? [] : configuration.prompt_order?.find((list: any) => String(list.character_id) === String(character.id))?.order ?? [];
    const promptQueries = {
        getPromptById(identifier: unknown) { return queryPrompts('getPromptById', configuration => promptById(configuration, identifier)); },
        getPromptIndexById(identifier: unknown) { return queryPrompts('getPromptIndexById', configuration => configuration.prompts?.findIndex((item: any) => item.identifier === identifier) ?? -1); },
        getPromptOrderForCharacter(character: any) { return queryPrompts('getPromptOrderForCharacter', configuration => promptOrder(configuration, character)); },
        getPromptOrderEntry(character: any, identifier: unknown) { return queryPrompts('getPromptOrderEntry', configuration => promptOrder(configuration, character).find((entry: any) => entry.identifier === identifier) ?? null); },
        getPromptsForCharacter(character: any, onlyEnabled: unknown = false) {
            return queryPrompts('getPromptsForCharacter', configuration => promptOrder(configuration, character)
                .map((entry: any) => onlyEnabled === true && entry.enabled !== true ? null : promptById(configuration, entry.identifier))
                .filter((prompt: any) => prompt !== null));
        },
        isPromptDisabledForActiveCharacter(identifier: unknown) {
            return queryPrompts('isPromptDisabledForActiveCharacter', configuration => {
                const entry = promptOrder(configuration, { id: 100001 }).find((entry: any) => entry.identifier === identifier);
                return entry ? !entry.enabled : false;
            });
        },
        getActiveGroupCharacters() {
            const { owner, checkOwner } = promptOwner('getActiveGroupCharacters');
            const members = (owner.groupMembers || []).map((member: string) => member && member.substring(0, member.lastIndexOf('.')));
            checkOwner();
            return members;
        },
    };
    function getPromptCollection(generationType?: unknown) {
        const { owner, checkOwner } = promptOwner('getPromptCollection');
        const configuration = requireSettings();
        generationType = String(generationType || 'normal').toLowerCase().trim();
        checkOwner();
        const { PromptCollection } = host.getPromptClasses();
        const collection = new PromptCollection();
        const order = configuration.prompt_order?.find((value: any) => String(value.character_id) === '100001')?.order ?? [];
        const options = promptOptions(owner);
        for (const entry of order) {
            const prompt = configuration.prompts?.find((value: any) => value && value.identifier === entry.identifier);
            if (!prompt) continue;
            const trigger = prompt.injection_trigger;
            const allowed = entry.enabled && (!Array.isArray(trigger) || !trigger.length || trigger.includes(generationType));
            if (!allowed && entry.identifier !== 'main') continue;
            // Detach nested trigger data from the frozen safe-preset snapshot.
            const detached = JSON.parse(JSON.stringify(prompt));
            if (!allowed) detached.content = '';
            collection.add(prepareOwnedPrompt(detached, options, checkOwner));
        }
        checkOwner();
        return collection;
    }
    // The source methods schedule work and return void. Never hold a slash
    // callback open while dry-run listeners may themselves execute commands.
    let renderTimer: number | undefined, renderVersion = 0;
    let panel: HTMLDetailsElement | undefined;
    let displayRetired = false;
    function cancelRender() {
        ++renderVersion;
        if (renderTimer !== undefined) _w.clearTimeout(renderTimer);
        renderTimer = undefined;
    }
    const retireDisplay = () => { displayRetired = true; cancelRender(); };
    _w.addEventListener?.('pagehide', retireDisplay, { once: true });
    _w.addEventListener?.('freeze', retireDisplay, { once: true });
    // Saved-state projection only builds the read-only UI owned by this module.
    // It never prepares prompts, acquires a macro owner, or starts a dry run.
    interface PromptListContent { summary: HTMLElement; status: HTMLElement; list: HTMLOListElement }
    function buildPromptList(document: Document, configuration: Record<string, any>, message: string) {
        const summary = document.createElement('summary'), status = document.createElement('small'), list = document.createElement('ol');
        summary.textContent = 'Prompt Manager';
        summary.style.cssText = 'font-weight:600;cursor:pointer';
        status.textContent = message;
        list.id = 'completion_prompt_manager_list';
        list.style.cssText = 'padding:0;margin:8px 0 0;list-style:none;max-height:20rem;overflow:auto';
        for (const entry of promptOrder(configuration, { id: 100001 })) {
            const prompt = promptById(configuration, entry.identifier);
            if (!prompt) continue;
            const row = document.createElement('li'), label = document.createElement('span'), state = document.createElement('small');
            row.className = 'completion_prompt_manager_prompt' + (entry.enabled ? '' : ' completion_prompt_manager_prompt_disabled');
            row.dataset.pmIdentifier = prompt.identifier;
            row.style.cssText = 'display:flex;align-items:baseline;justify-content:space-between;gap:12px;border-top:1px solid #45484d;padding:7px 0';
            label.className = 'completion_prompt_manager_prompt_name';
            label.style.overflowWrap = 'anywhere';
            label.textContent = prompt.name || prompt.identifier;
            state.textContent = entry.enabled ? 'Enabled' : 'Disabled';
            row.append(label, state); list.append(row);
        }
        if (!list.childElementCount) status.textContent += ' · No prompt entries';
        return { summary, status, list };
    }
    function replacePromptList(target: HTMLDetailsElement, content: PromptListContent) {
        const scroll = target.querySelector('ol')?.scrollTop ?? 0, panelScroll = target.scrollTop;
        target.replaceChildren(content.summary, content.status, content.list);
        content.list.scrollTop = scroll;
        target.scrollTop = panelScroll;
    }
    function scheduleRender(refresh: boolean, debounced: boolean) {
        const operation = debounced ? 'renderDebounced' : 'render';
        if (!host.promptDisplay) return unsupported('promptManager.' + operation);
        if (displayRetired) throw Error('Prompt Manager browser is no longer active.');
        const { owner, checkOwner } = promptOwner(operation);
        const display = host.promptDisplay();
        if (display.main_api !== 'openai') return;
        const holder = _w.document.getElementById('top-settings-holder');
        if (!holder || !display.active) throw Error('Prompt Manager requires an active approved browser panel.');
        const preview = refresh && !!owner.characters[owner.characterId];
        if (preview && !display.canPreview) return unsupported('promptManager.' + operation + ' (dry run requires managed generation approval)');
        const configuration = requireSettings();
        const version = ++renderVersion;
        _w.clearTimeout(renderTimer);
        const current = () => {
            if (displayRetired || version !== renderVersion || !holder.isConnected || _w.document.getElementById('top-settings-holder') !== holder) return false;
            checkOwner();
            const state = host.promptDisplay();
            return state.active && state.main_api === 'openai' && configuration === requireSettings();
        };
        const deadline = Date.now() + 1024 * 1024;
        const run = async () => {
            if (!current()) return;
            if (host.promptDisplay().busy) {
                if (Date.now() > deadline) throw Error('Prompt Manager timed out waiting for generation.');
                renderTimer = _w.setTimeout(start, 100);
                return;
            }
            let failed = false;
            if (preview) {
                try { await display.preview(); }
                catch (error) {
                    if (!current()) return;
                    failed = true;
                    host.diagnostic(error);
                }
                if (!current()) return;
            }
            const document: Document = holder.ownerDocument;
            const content = buildPromptList(document, configuration, failed ? 'Dry run failed. Showing saved order.' : preview ? 'Dry run complete · Read only' : 'Saved order · Read only');
            if (!current()) return;
            if (!panel || panel.parentElement !== holder) {
                panel = document.createElement('details'); panel.open = true;
                panel.id = 'completion_prompt_manager';
                panel.style.cssText = 'padding:12px 16px;margin:8px;border:1px solid #45484d;border-radius:8px;background:#202124;color:#f3f4f5;font:15px/1.45 system-ui,sans-serif';
                holder.append(panel);
            }
            replacePromptList(panel, content);
        };
        const start = () => void run().catch(host.diagnostic);
        renderTimer = _w.setTimeout(start, debounced ? 1000 : 0);
    }
    const getChatCompletionErrorMessage = (data: any, response: any) => {
        const error = data?.error ?? data?.detail?.error;
        const message = typeof error === 'string' ? error : (error?.message || error?.code || error?.type);
        return String(message || (!response.ok && response.statusText) || host.t`Unknown error`);
    };
    const openaiModule = {
        Message, MessageCollection, ChatCompletion, TokenHandler, IdentifierNotFoundError,
        chat_completion_sources: sources, oai_settings, getChatCompletionModel,
        getPresetApplicationPromise: () => presetApplicationPromise,
        custom_prompt_post_processing_types: { NONE: '', CLAUDE: 'claude', MERGE: 'merge', MERGE_TOOLS: 'merge_tools', SEMI: 'semi', SEMI_TOOLS: 'semi_tools', STRICT: 'strict', STRICT_TOOLS: 'strict_tools', SINGLE: 'single' },
        reasoning_effort_types: { auto: 'auto', low: 'low', medium: 'medium', high: 'high', min: 'min', max: 'max' },
        verbosity_levels: { auto: 'auto', low: 'low', medium: 'medium', high: 'high' },
        tool_reasoning_modes: { DISABLED: 'disabled', SINCE_LAST_USER: 'since_last_user', ACTIVE_CHAIN: 'active_chain' },
        ZAI_ENDPOINT: { COMMON: 'common', CODING: 'coding' }, POLLINATIONS_ENDPOINT: { AUTHENTICATED: 'authenticated', ANONYMOUS: 'anonymous' },
        SILICONFLOW_ENDPOINT: { GLOBAL: 'global', CN: 'cn' }, MINIMAX_ENDPOINT: { GLOBAL: 'global', CN: 'cn' },
        getPromptPosition: (position: number) => position == 2 ? 'start' : position == 0 ? 'end' : false,
        getPromptRole: (role: number) => role === 1 ? 'user' : role === 2 ? 'assistant' : 'system',
        isImageInliningSupported: () => false, isVideoInliningSupported: () => false, isAudioInliningSupported: () => false,
        promptManager: readOnly(Object.assign({ getPromptCollection, preparePrompt,
            get messages() {
                const { owner } = promptOwner('messages');
                if (!packed || owner.chatId !== packed.chatId || owner.groupId !== packed.groupId || (!owner.groupId && owner.characterId !== packed.characterId)) return null;
                return packed.messages;
            },
            render: (refresh = true) => scheduleRender(refresh === true, false),
            renderDebounced: (refresh = true) => scheduleRender(refresh === true, true),
        }, promptQueries), 'promptManager'),
        proxies: readOnly(Object.create(null), 'proxies (proxy presets are private)'),
        prepareOpenAIMessages: async (..._args: any[]) => unsupported('prepareOpenAIMessages (native prompt preparation is not bound)'),
        sendOpenAIRequest: async (..._args: any[]) => unsupported('sendOpenAIRequest (native generation admission is required)'),
        setOpenAIMessages: blocked('setOpenAIMessages (chat state is not bound)'),
        setOpenAIMessageExamples: blocked('setOpenAIMessageExamples (chat state is not bound)'),
        setupChatCompletionPromptManager: blocked('setupChatCompletionPromptManager (upstream prompt manager UI)'),
        loadOpenAISettings: blocked('loadOpenAISettings (provider settings writes are not exposed)'),
        getStreamingReply(data: any, state: any, { chatCompletionSource = null, overrideShowThoughts = null }: any = {}) {
            const source = chatCompletionSource ?? requireSettings().chat_completion_source;
            const thoughts = overrideShowThoughts ?? requireSettings().show_thoughts;
            if (source === 'claude') {
                if (thoughts) state.reasoning += data?.delta?.thinking || '';
                return data?.delta?.text || '';
            }
            if (['makersuite', 'vertexai'].includes(source)) {
                const parts = data?.candidates?.[0]?.content?.parts || [];
                const inline = parts.filter((part: any) => part.inlineData && !part.thought).map((part: any) => part.inlineData);
                if (inline.length > 0) state.images.push(...inline.map((image: any) => `data:${image.mimeType};base64,${image.data}`).filter(host.isDataURL));
                if (thoughts) state.reasoning += parts.filter((part: any) => part.thought).map((part: any) => part.text)[0] || '';
                for (const part of parts) if (part.thoughtSignature && typeof part.text === 'string') state.signature = part.thoughtSignature;
                return parts.filter((part: any) => !part.thought).map((part: any) => part.text)[0] || '';
            }
            if (source === 'cohere') return data?.delta?.message?.content?.text || data?.delta?.message?.tool_plan || '';
            if (['deepseek', 'xai'].includes(source)) {
                if (thoughts) state.reasoning += data.choices?.filter((item: any) => item?.delta?.reasoning_content)?.[0]?.delta?.reasoning_content || '';
                return data.choices?.[0]?.delta?.content || '';
            }
            if (source === 'openrouter') {
                const urls = data?.choices?.[0]?.delta?.images?.filter((item: any) => item.type === 'image_url')?.map((item: any) => item?.image_url?.url) || [];
                if (urls.length > 0) state.images.push(...urls.filter(host.isDataURL));
                if (thoughts) state.reasoning += data.choices?.find((item: any) => item?.delta?.reasoning)?.delta.reasoning ?? data.choices?.find((item: any) => item?.delta?.reasoning_content)?.delta.reasoning_content ?? data.choices?.find((item: any) => item?.message?.reasoning)?.message.reasoning ?? data.choices?.find((item: any) => item?.message?.reasoning_content)?.message.reasoning_content ?? '';
                const details = [...(data?.choices?.[0]?.delta?.reasoning_details || []), ...(data?.choices?.[0]?.message?.reasoning_details || [])];
                for (const detail of details) if (detail.type === 'reasoning.encrypted' && detail.data) {
                    const toolId = typeof detail.id === 'string' && /^(tool_|call_)/.test(detail.id);
                    if (typeof detail.id === 'string' && detail.id.length > 0) state.toolSignatures[detail.id] = detail.data;
                    if (!toolId) state.signature = detail.data;
                }
            } else if (['custom', 'pollinations', 'aimlapi', 'moonshot', 'cometapi', 'electronhub', 'nanogpt', 'zai', 'siliconflow', 'chutes', 'workers_ai', 'fireworks'].includes(source)) {
                if (thoughts) state.reasoning += data.choices?.find((item: any) => item?.delta?.reasoning_content)?.delta.reasoning_content ?? data.choices?.find((item: any) => item?.delta?.reasoning)?.delta.reasoning ?? '';
            } else if (source === 'mistralai') {
                if (thoughts) state.reasoning += data.choices?.find((item: any) => item?.delta?.content?.[0]?.thinking)?.delta.content[0].thinking[0]?.text || '';
                const content = data.choices?.[0]?.delta?.content ?? data.choices?.[0]?.message?.content ?? data.choices?.[0]?.text ?? '';
                return Array.isArray(content) ? content.map(item => item.text).filter(item => item).join('') : content;
            }
            return data.choices?.[0]?.delta?.content ?? data.choices?.[0]?.message?.content ?? data.choices?.[0]?.text ?? '';
        },
        tryParseStreamingError(response: any, decoded: string, { quiet = false }: any = {}) {
            try {
                const data = JSON.parse(decoded);
                if (!data) return;
                if (data.quota_error) {
                    if (!quiet) void host.renderTemplateAsync('quotaError').then((html: string) => host.popup.Popup.show.text('Quota Error', html));
                    return;
                }
                if (data?.error?.message?.includes('requires moderation') && !quiet) {
                    const reason = `Reasons: ${data?.error?.metadata?.reasons?.join(', ') ?? '(N/A)'}`;
                    _w.toastr.info(data?.error?.metadata?.flagged_input ?? '(N/A)', reason, { timeOut: 10000 });
                }
                if (quiet) return;
                if (data.error) _w.toastr.error(getChatCompletionErrorMessage(data, response), 'Chat Completion API');
                else if (data.message) _w.toastr.error(data.message, 'Chat Completion API');
                else if (data.detail) _w.toastr.error(getChatCompletionErrorMessage(data, response), 'Chat Completion API');
            } catch {
                // Source intentionally swallows parsing and diagnostic errors alike.
                // Callers remain responsible for HTTP/stream terminal validation.
            }
        },
    };
    const freezeSettings = (value: any): any => {
        if (value && typeof value === 'object' && !Object.isFrozen(value)) {
            for (const item of Object.values(value)) freezeSettings(item);
            Object.freeze(value);
        }
        return value;
    };
    Object.defineProperty(openaiModule, 'getToolCallingSettings', { value: requireSettings });
    Object.defineProperty(openaiModule, 'applyPromptMessages', { value: (layout: import('../prompt-messages.js').PromptLayout | null, chat: unknown[]) => {
        const { owner, checkOwner } = promptOwner('messages');
        const messages = layout && restoreMessages!(layout, chat, (role, content, id) => new Message(role, content, id!), MessageCollection);
        checkOwner();
        packed = messages ? { messages, chatId: owner.chatId, groupId: owner.groupId, characterId: owner.characterId } : undefined;
    } });
    Object.defineProperty(openaiModule, 'observePresetApplication', { value: (completion: Promise<void>) => { presetApplicationPromise = completion; } });
    Object.defineProperty(openaiModule, 'applyPromptOrder', { value: (order: unknown[]) => {
        const { checkOwner } = promptOwner('applyPromptOrder');
        const display = host.promptDisplay();
        if (!display.active) throw Error('Prompt Manager browser is no longer active.');
        const next = freezeSettings({ ...requireSettings(), prompt_order: order });
        checkOwner();
        settings = next;
        // Changing an entry does not grant permission to evaluate its macros.
        scheduleRender(display.canPreview, false);
    } });
    Object.defineProperty(openaiModule, 'applySavedPresetState', { value: (snapshot: Record<string, unknown>, controls?: Array<{ key: string; value: unknown }>) => {
        const table = host.presetSettingControls;
        if (controls !== undefined && (!Array.isArray(controls) || controls.some(operation => {
            const key = operation?.key;
            const control = table && typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
            return !control || !control[0] || control[3] || key === 'extensions' || operation.value === undefined;
        }))) throw Error('Invalid saved preset control operations.');
        extensionDraft = JSON.parse(JSON.stringify(snapshot.extensions ?? {}));
        settings = freezeSettings(snapshot);
        cancelRender();
        const document: Document | undefined = _w.document;
        const active = () => !displayRetired && (!host.promptDisplay || host.promptDisplay().active);
        if (!document || !active()) return;
        const $ = _w.jQuery ?? _w.$;
        if (typeof $ === 'function' && controls?.length) {
            const counters: Record<string, [string, number?]> = {
                temperature: ['#temp_counter_openai', 2], frequency_penalty: ['#freq_pen_counter_openai', 2],
                presence_penalty: ['#pres_pen_counter_openai', 2], top_p: ['#top_p_counter_openai', 2],
                top_k: ['#top_k_counter_openai', 0], top_a: ['#top_a_counter_openai'],
                min_p: ['#min_p_counter_openai'], repetition_penalty: ['#repetition_penalty_counter_openai'],
            };
            for (const { key, value } of controls) {
                if (!active()) return;
                const control = table[key];
                const element = $(control[0]);
                if (!element.length) continue;
                if (control[2]) element.prop('checked', value);
                else element.val(value);
                const counter = counters[key];
                if (counter) {
                    const number = Number(element.val());
                    $(counter[0]).val(counter[1] === undefined ? number : number.toFixed(counter[1]));
                }
                element.trigger('input', { source: 'preset' });
            }
        }
        const holder = document.getElementById('top-settings-holder');
        if (!active() || !panel?.isConnected || panel.parentElement !== holder || host.promptDisplay?.().main_api !== 'openai') return;
        replacePromptList(panel, buildPromptList(document, requireSettings(), 'Saved order · Read only'));
    } });
    Object.defineProperty(openaiModule, 'initialize', { value: async () => {
        const snapshot = await host.request('openai.settings', {});
        extensionDraft = JSON.parse(JSON.stringify(snapshot.extensions ?? {}));
        settings = freezeSettings(snapshot);
    } });
    return { '/scripts/openai.js': openaiModule };
}
