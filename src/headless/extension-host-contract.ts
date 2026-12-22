/** Virtual module IDs implemented inside the server extension VM. Never static routes. */
export const EXTENSION_HOST_MODULES = [
    '/script.js', '/lib.js', '/lib/eventemitter.js',
    '/scripts/extensions.js', '/scripts/st-context.js', '/scripts/events.js',
    '/scripts/event-types.js', '/scripts/utils.js', '/scripts/templates.js',
    '/scripts/popup.js', '/scripts/i18n.js', '/scripts/power-user.js',
    '/scripts/action-loader.js', '/scripts/loader.js',
    '/scripts/chats.js', '/scripts/tags.js', '/scripts/group-chats.js',
    '/scripts/PromptManager.js', '/scripts/sse-stream.js', '/scripts/world-info.js',
    '/scripts/tokenizers.js',
    '/scripts/personas.js', '/scripts/reasoning.js', '/scripts/swipe-picker.js',
    '/scripts/user.js',
    '/scripts/macros.js',
    '/scripts/openai.js',
    '/scripts/tool-calling.js',
    '/scripts/preset-manager.js',
    '/scripts/extensions/regex/engine.js',
    '/scripts/extensions/quick-reply/src/AutoExecuteHandler.js',
    '/scripts/extensions/quick-reply/src/ui/ButtonUi.js',
    '/scripts/extensions/quick-reply/src/ui/ctx/ContextMenu.js',
    '/scripts/extensions/quick-reply/src/ui/ctx/MenuItem.js',
    '/scripts/extensions/quick-reply/src/ui/ctx/MenuHeader.js',
    '/scripts/extensions/quick-reply/src/ui/ctx/SubMenu.js',
    '/scripts/authors-note.js', '/scripts/constants.js', '/scripts/RossAscends-mods.js',
    '/scripts/slash-commands.js', '/scripts/slash-commands/SlashCommand.js',
    '/scripts/slash-commands/AbstractEventTarget.js',
    '/scripts/slash-commands/SlashCommandAbortController.js',
    '/scripts/slash-commands/SlashCommandBreakController.js',
    '/scripts/slash-commands/SlashCommandDebugController.js',
    '/scripts/slash-commands/SlashCommandClosureResult.js',
    '/scripts/slash-commands/SlashCommandExecutor.js',
    '/scripts/slash-commands/SlashCommandBreakPoint.js',
    '/scripts/slash-commands/SlashCommandNamedArgumentAssignment.js',
    '/scripts/slash-commands/SlashCommandUnnamedArgumentAssignment.js',
    '/scripts/slash-commands/SlashCommandScope.js',
    '/scripts/slash-commands/SlashCommandParserError.js',
    '/scripts/slash-commands/SlashCommandExecutionError.js',
    '/scripts/slash-commands/SlashCommandArgument.js',
    '/scripts/slash-commands/SlashCommandEnumValue.js',
    '/scripts/slash-commands/SlashCommandCommonEnumsProvider.js',
    '/scripts/slash-commands/SlashCommandParser.js',
    '/scripts/slash-commands/SlashCommandBrowser.js',
] as const;

// Every native-snapshot initializer is declared here so inspection and execution
// agree on startup permissions. Pure host modules need no account-data grant.
const SNAPSHOT_INITIALIZERS = [
    '/script.js', '/scripts/extensions.js', '/scripts/user.js', '/scripts/personas.js',
    '/scripts/reasoning.js', '/scripts/world-info.js', '/scripts/openai.js',
    '/scripts/preset-manager.js', '/scripts/extensions/regex/engine.js',
    '/scripts/slash-commands/SlashCommandCommonEnumsProvider.js',
    '/scripts/extensions/quick-reply/src/ui/ButtonUi.js',
] as const;

export function extensionHostStartupModules(modules: Readonly<Record<string, string>>): string[] {
    const sources = Object.values(modules);
    const uses = (file: string) => sources.some(source => source.includes(`https://extension.invalid${file}`));
    const required = new Set<string>();
    for (const file of SNAPSHOT_INITIALIZERS) if (uses(file)) required.add(file);
    if (required.has('/script.js') || required.has('/scripts/extensions.js') || required.has('/scripts/slash-commands/SlashCommandCommonEnumsProvider.js') || uses('/scripts/st-context.js') || uses('/scripts/macros.js') || uses('/scripts/tags.js') || uses('/scripts/group-chats.js') || uses('/scripts/swipe-picker.js')) {
        for (const file of ['/script.js', '/scripts/extensions/regex/engine.js', '/scripts/personas.js', '/scripts/reasoning.js', '/scripts/openai.js', '/scripts/slash-commands/SlashCommandCommonEnumsProvider.js']) required.add(file);
    }
    if (uses('/scripts/st-context.js')) required.add('/scripts/preset-manager.js');
    return [...required];
}
