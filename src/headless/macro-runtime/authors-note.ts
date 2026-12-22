import { MacroRegistry, MacroCategory } from './compat/engine/MacroRegistry.js';
import { MacrosParser } from './compat/legacy.js';
import { activeFrame, characters, this_chid, chat_metadata } from './platform.js';

/** Source authors-note.js accessors; both registries are initialized in a neutral frame. */
export function registerAuthorsNoteMacros() {
    const definitions = [
        { name: 'authorsNote', description: 'The contents of the Author\'s Note', handler: () => chat_metadata.note_prompt ?? '' },
        { name: 'charAuthorsNote', description: 'The contents of the Character Author\'s Note', handler: () => {
            if (this_chid === undefined) return '';
            const filename = characters[this_chid]?.avatar?.replace(/\.[^/.]+$/, '') ?? null;
            return activeFrame()?.authorNote?.chara?.find((note: any) => note.name === filename)?.prompt ?? '';
        } },
        { name: 'defaultAuthorsNote', description: 'The contents of the Default Author\'s Note', handler: () => activeFrame()?.authorNote?.default ?? '' },
    ];
    for (const { name, description, handler } of definitions) {
        MacrosParser.registerMacro(name, handler, description);
        MacroRegistry.registerMacro(name, { category: MacroCategory.PROMPTS, description, handler });
    }
}
