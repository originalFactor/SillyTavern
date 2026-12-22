import type { BuiltPrompt } from './prompt.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

// The worker and browser already exchange the complete chat. Only send the
// collection structure and metadata omitted by ChatCompletion.getChat().
type Leaf = { identifier?: string; tokens: number; index: number; role?: string; content?: string };
export type PromptLayout = { identifier: string; collection: (PromptLayout | Leaf | null)[]; overriddenPrompts?: string[] };

export function describePromptMessages(root: any): PromptLayout {
    let index = 0;
    const describe = (group: any): PromptLayout => {
        const overrides = group === root && typeof group.getOverriddenPrompts === 'function' ? group.getOverriddenPrompts() : undefined;
        return {
            identifier: group.identifier,
            // A hole in prompt order is not an undefined JSON callback argument.
            collection: Array.from(group.collection, (item: any) => {
                if (!item) return null;
                if (item.collection) return describe(item);
                const { identifier, tokens, role, content } = item;
                // The displaced history row in continueNudge has no identifier.
                const leaf: Leaf = { tokens, index: content || item.tool_calls ? index++ : -1 };
                if (identifier !== undefined) leaf.identifier = identifier;
                if (leaf.index < 0) {
                    leaf.role = role;
                    if (content !== undefined) leaf.content = content;
                }
                return leaf;
            }),
            ...(Array.isArray(overrides) ? { overriddenPrompts: [...overrides] } : {}),
        };
    };
    return describe(root);
}

// Also serialized into the owning browser realm, using its module constructors.
export function restorePromptMessages<T extends { collection: any[] }>(layout: PromptLayout, chat: any[], create: (role: string, content: any, identifier: string | undefined) => any, Collection: new (identifier: string) => T): T {
    const root = new Collection(layout.identifier);
    if (Array.isArray(layout.overriddenPrompts)) (root as T & { overriddenPrompts: string[] }).overriddenPrompts = [...layout.overriddenPrompts];
    root.collection.length = layout.collection.length;
    layout.collection.forEach((item, position) => {
        if (!item) return; // JSON represents sparse prompt-order slots as null.
        if ('collection' in item) {
            root.collection[position] = restorePromptMessages(item, chat, create, Collection);
            return;
        }
        const row = item.index === -1 ? item : chat[item.index];
        const content = typeof row.content === 'object' ? structuredClone(row.content) : row.content;
        const message = create(row.role, content, item.identifier);
        message.tokens = item.tokens;
        if (row.name) message.name = row.name;
        if (row.tool_calls) message.tool_calls = structuredClone(row.tool_calls);
        if (row.signature) message.signature = row.signature;
        if (row.reasoning) message.reasoning = row.reasoning;
        root.collection[position] = message;
    });
    return root;
}

type Packed = { layout: PromptLayout | null; selection: HelperSelection };
const builtPrompts = new WeakMap<BuiltPrompt, Packed & { rows: BuiltPrompt['messages'] }>();
const pending = new WeakMap<object, Packed>();

export function rememberPromptMessages(built: BuiltPrompt, layout: PromptLayout, selection: HelperSelection) {
    builtPrompts.set(built, { layout, selection, rows: built.messages.slice() });
}

/** Keep the handoff off plugin inputs, provider requests and public event arguments. */
export function stagePromptMessages(built: BuiltPrompt, event: object) {
    const packed = builtPrompts.get(built);
    if (!packed) return;
    builtPrompts.delete(built);
    const { layout, selection, rows } = packed;
    // Plugins may insert messages. Never attach an identifier to a replacement
    // row or reintroduce content removed by a hook.
    if (layout && (rows.length !== built.messages.length || rows.some((row, index) => row !== built.messages[index]))) {
        const positions = new Map(built.messages.map((row, index) => [row, index]));
        if (rows.some(row => !positions.has(row))) {
            pending.set(event, { layout: null, selection });
            return;
        }
        const update = (group: PromptLayout) => group.collection.forEach(item => {
            if (!item) return;
            if ('collection' in item) update(item);
            else if (item.index >= 0) item.index = positions.get(rows[item.index])!;
        });
        update(layout);
    }
    pending.set(event, { layout, selection });
}

export function takePromptMessages(event: unknown) {
    if (!event || typeof event !== 'object') return;
    const packed = pending.get(event);
    pending.delete(event);
    return packed;
}
