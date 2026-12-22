import { ApiError } from './contract.js';

export type NativeQuickReplySetLinkEdit = { action: 'toggle' | 'on' | 'off'; name: string; isVisible: boolean };
type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Source add is a no-op for an existing link; remove/toggle removes only the first duplicate. */
export function editNativeQuickReplySetLinks(value: unknown, edit: NativeQuickReplySetLinkEdit): { changed: boolean; config: JsonObject } {
    if (value !== undefined && value !== null && !object(value)) throw new ApiError(422, 'storage', 'Quick Reply config is invalid.');
    const config = value ?? {};
    const list = (config as JsonObject).setList ?? [];
    if (!Array.isArray(list) || list.some(link => !object(link) || typeof link.set !== 'string' || (link.isVisible !== undefined && typeof link.isVisible !== 'boolean'))) {
        throw new ApiError(422, 'storage', 'Quick Reply set links are invalid.');
    }
    const index = list.findIndex(link => link.set === edit.name);
    if ((edit.action === 'on' && index >= 0) || (edit.action === 'off' && index < 0)) return { changed: false, config: config as JsonObject };
    const setList = index >= 0
        ? [...list.slice(0, index), ...list.slice(index + 1)]
        : [...list, { set: edit.name, isVisible: edit.isVisible }];
    return { changed: true, config: { ...config, setList } };
}
