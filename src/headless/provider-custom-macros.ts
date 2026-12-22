import { createMacroContext } from './macros.js';
import { expandSavedProviderSettings } from './provider.js';
import { listExtensions } from './prompt-settings.js';
import type { HeadlessSession } from './session.js';

/** Prepare the public Claude prefill, then private custom connection macros.
 * Both share bounded evaluation and the pre-dispatch effect publication fence;
 * private connection text never enters the worker or public callbacks.
 */
export async function prepareProviderMacros(
    session: HeadlessSession,
    character: Record<string, any>,
    chat: any[],
    options: Record<string, any>,
    publishEffects: (effects: any) => void | Promise<void>,
    stopped: () => boolean,
): Promise<string | undefined> {
    if (stopped()) return;
    if (session.settings.main_api !== 'openai') return;
    let context: ReturnType<typeof createMacroContext> | undefined;
    let prefill: string | undefined;
    const settings = session.settings.oai_settings ?? {};
    if (settings.chat_completion_source === 'claude' && options.type !== 'quiet' && !(options.type === 'continue' && settings.continue_prefill)) {
        context = createMacroContext(session, character, chat, { ...options, extensions: listExtensions(session) });
        prefill = context.expand(options.type === 'impersonate' ? settings.assistant_impersonation : settings.assistant_prefill);
    }
    expandSavedProviderSettings(session, (text, model) => {
        context ??= createMacroContext(session, character, chat, { ...options, overrides: { model }, extensions: listExtensions(session) });
        return context.expand(text);
    });
    if (context && !stopped()) await publishEffects(context.effects());
    return prefill;
}
