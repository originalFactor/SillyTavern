import { ApiError } from './contract.js';
import type { SlashCommandRegistry } from './slash-runtime/index.js';

const pages = {
    help: 'SillyTavern help\n/? slash — commands and arguments\n/? format — chat formatting\n/? hotkeys — keyboard shortcuts\n/? macros — text replacements',
    formatting: 'Chat formatting\n**bold**, *italic*, `inline code`, > block quote, and fenced code blocks using three backticks. The native display sanitizes rendered Markdown.',
    hotkeys: 'Keyboard shortcuts\nTab and Shift+Tab move between controls. Enter activates a focused button. Escape closes the mobile navigation menu.',
    slash_commands: 'Slash commands — separate commands with | to pass the result forward. Use name=value for named arguments.',
    macros: 'Macros — use double braces around a name. Separate arguments with ::, for example {{getvar::key}}.',
};
export type HelpTopic = keyof typeof pages;

export function helpTopic(value: string): HelpTopic {
    switch (value.trim().toLowerCase()) {
        case 'slash': case 'commands': case 'slashes': case 'slash commands': case '1': return 'slash_commands';
        case 'format': case 'formatting': case 'formats': case 'chat formatting': case '2': return 'formatting';
        case 'hotkeys': case 'hotkey': case '3': return 'hotkeys';
        case 'macros': case 'macro': case '4': return 'macros';
        default: return 'help';
    }
}

/** A native message, not a template or executable command browser. No callback or enum provider runs. */
export function nativeHelpText(type: HelpTopic, commands: SlashCommandRegistry['commands'], macroNames?: () => string[]) {
    if (!Object.hasOwn(pages, type)) throw new ApiError(422, 'unsupported', 'Unsupported native system message type.');
    const lines: string[] = [];
    let bytes = 0;
    const line = (text: string) => {
        // Keep examples inert if a saved system message is later processed as Markdown or macros.
        const literal = text.replace(/[&<>{}]/g, char => `&#${char.charCodeAt(0)};`);
        bytes += Buffer.byteLength(literal) + 1;
        if (bytes > 1_048_576) throw new ApiError(413, 'validation', 'Native help exceeds 1 MiB.');
        lines.push(literal);
    };
    line(pages[type]);
    if (type === 'slash_commands') {
        const names = new Map<object, string[]>();
        for (const key of Object.keys(commands).sort()) {
            const command = commands[key];
            const existing = names.get(command);
            if (existing) { existing.push(key); continue; }
            names.set(command, [key]);
        }
        for (const keys of names.values()) {
            const command = commands[keys[0]];
            const args = (command.namedArgumentList ?? []).map(arg => `${arg.name}=${arg.isRequired ? '<required>' : '[optional]'}`);
            const description = typeof command.helpString === 'string' ? command.helpString.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
            line([keys.map(key => `/${key}`).join(', '), ...args, description].filter(Boolean).join(' '));
        }
    } else if (type === 'macros') {
        for (const name of [...new Set(macroNames?.() ?? ['char', 'user', 'getvar', 'setvar'])].sort()) line(`{{${name}}}`);
    }
    return lines.join('\n');
}
