import type { HeadlessSession } from './session.js';
import { readSettings, writeSettings } from './session.js';
import { activePromptOrder, promptManagerConfiguration, readPromptManager } from './prompt-manager.js';

type PromptSelection = { [name: string]: unknown; identifier?: unknown; name?: unknown; return?: unknown };
type PromptRow = { identifier: unknown; name?: unknown };
type PromptOrderRow = { identifier: unknown; enabled?: unknown };
type PromptConfiguration = { prompts: PromptRow[]; order: PromptOrderRow[] };
type PromptOrderDocument = { order?: unknown; [key: string]: unknown };
type AssertActive = () => void;

function parseSelection(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string') return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [value];
    } catch {
        return [value];
    }
}

function promptConfiguration(value: unknown): PromptConfiguration {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !('prompts' in value) || !('order' in value)) return { prompts: [], order: [] };
    const promptValues: unknown[] = Array.isArray(value.prompts) ? value.prompts : [];
    const orderValues: unknown[] = Array.isArray(value.order) ? value.order : [];
    const prompts = promptValues.filter((item): item is PromptRow => item !== null && typeof item === 'object' && !Array.isArray(item) && 'identifier' in item);
    const order = orderValues.filter((item): item is PromptOrderRow => item !== null && typeof item === 'object' && !Array.isArray(item) && 'identifier' in item);
    return { prompts, order };
}

function selectedPromptIds(args: PromptSelection, config: PromptConfiguration): string[] {
    const ids = parseSelection(args.identifier)
        .filter((identifier): identifier is string => typeof identifier === 'string' && config.prompts.some(prompt => prompt.identifier === identifier));
    for (const name of parseSelection(args.name)) {
        if (typeof name !== 'string') continue;
        for (const prompt of config.prompts) if (prompt.name === name && typeof prompt.identifier === 'string') ids.push(prompt.identifier);
    }
    return [...new Set(ids)];
}

function promptStates(identifiers: readonly string[], config: PromptConfiguration): Map<string, boolean> {
    const states = new Map<string, boolean>();
    for (const identifier of identifiers) {
        const entry = config.order.find(item => item.identifier === identifier && typeof item.enabled === 'boolean');
        if (entry && typeof entry.enabled === 'boolean') states.set(identifier, entry.enabled);
    }
    return states;
}

/** Source-compatible read shape for /getpromptentry and its alias. */
export function getNativePromptEntry(session: HeadlessSession, args: PromptSelection, assertActive: AssertActive): unknown {
    assertActive();
    const config = promptConfiguration(readPromptManager(session));
    const states = promptStates(selectedPromptIds(args, config), config);
    let returnType = args.return ?? 'simple';
    if (returnType === 'simple' && states.size > 1) returnType = args.identifier ? 'dict' : 'list';
    if (returnType === 'list') return [...states.values()];
    if (returnType === 'dict') return Object.fromEntries(states);
    return [...states.values()][0];
}

/** Persist only selected active-order bits; prompt payloads and other orders stay opaque. */
export function setNativePromptEntry(session: HeadlessSession, args: PromptSelection, target: string, assertActive: AssertActive, publish?: (write: () => void) => void): string {
    assertActive();
    const settings: Record<string, unknown> = readSettings(session.directories);
    const config = promptConfiguration(promptManagerConfiguration(settings));
    const identifiers = selectedPromptIds(args, config);
    const states = promptStates(identifiers, config);
    if (states.size !== identifiers.length) throw Error('A selected prompt entry is not in the active prompt order.');
    if (!states.size) return '';

    const normalized = target.trim().toLowerCase();
    const toggles = normalized === '' || normalized === 'toggle' || normalized === 't';
    const turnsOn = ['on', 'true', '1'].includes(normalized);
    const turnsOff = ['off', 'false', '0'].includes(normalized);
    const updates = new Map<string, boolean>();
    for (const [identifier, current] of states) {
        updates.set(identifier, toggles ? !current : turnsOn ? true : turnsOff ? false : current);
    }

    const rawOai = settings.oai_settings;
    const oai: Record<string, unknown> = rawOai !== null && typeof rawOai === 'object' && !Array.isArray(rawOai)
        ? rawOai as Record<string, unknown>
        : {};
    settings.oai_settings = oai;
    const rawActiveOrder: unknown = activePromptOrder(oai);
    const selectedOrder = rawActiveOrder !== null && typeof rawActiveOrder === 'object' && !Array.isArray(rawActiveOrder)
        ? rawActiveOrder as PromptOrderDocument
        : undefined;
    const existingPrompts: unknown[] = Array.isArray(oai.prompts) ? oai.prompts : [];
    const order: unknown[] = selectedOrder && Array.isArray(selectedOrder.order)
        ? selectedOrder.order
        : existingPrompts.filter((item): item is Record<string, unknown> & { identifier: string } =>
            item !== null && typeof item === 'object' && !Array.isArray(item) && 'identifier' in item && typeof item.identifier === 'string')
            .map(prompt => {
                const identifier = prompt.identifier;
                const effective = config.order.find(entry => entry.identifier === identifier);
                return { identifier, enabled: typeof effective?.enabled === 'boolean' ? effective.enabled : prompt.enabled !== false };
            });
    for (const [identifier, enabled] of updates) {
        const entry = order.find((item): item is PromptOrderRow => item !== null && typeof item === 'object' && !Array.isArray(item) && 'identifier' in item && item.identifier === identifier);
        if (entry) entry.enabled = enabled;
        else order.push({ identifier, enabled });
    }

    const promptOrders = Array.isArray(oai.prompt_order) ? oai.prompt_order : [];
    if (selectedOrder) {
        selectedOrder.order = order;
    } else {
        oai.prompt_order = [...promptOrders, { character_id: 100001, order }];
    }
    assertActive();
    if (publish) publish(() => writeSettings(session.directories, settings));
    else writeSettings(session.directories, settings);
    return '';
}
