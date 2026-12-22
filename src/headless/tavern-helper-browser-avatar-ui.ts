import crypto from 'node:crypto';
import { ApiError, requireObject } from './contract.js';
import { readSettings, writeSettings, type HeadlessSession } from './session.js';

const GEOMETRY_FIELDS = ['top', 'left', 'right', 'bottom', 'margin', 'width', 'height'] as const;
const MAX_ENTRIES = 256;
const MAX_PROJECTION_BYTES = 256 * 1024;
const MAX_COORDINATE = 1_000_000;
const CSS_COORDINATE = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(px|em|rem|%|vw|vh)$/;
type Geometry = Record<string, number | string>;
export type BrowserAvatarUiSnapshot = {
    revision: string;
    movingUI: boolean;
    movingUIState: Record<string, Geometry>;
    zoomed_avatar_magnification: boolean;
};
const digest = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function movingUiId(value: unknown, stored = false): string {
    if (typeof value !== 'string' || !(value === 'qr--popout' || value.startsWith('zoomFor_')) || value.length > 1024 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
        throw new ApiError(stored ? 422 : 400, stored ? 'storage' : 'validation', 'Moving UI geometry IDs require zoomFor_ or qr--popout, at most 1024 characters and no control characters.');
    }
    return value;
}
function geometry(value: unknown, stored: boolean): Geometry {
    const fail = (): never => { throw new ApiError(stored ? 422 : 400, stored ? 'storage' : 'validation', 'Avatar geometry must contain only bounded numeric coordinates, safe CSS coordinates, and an unset margin.'); };
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    const input = value as Record<string, unknown>;
    if (!stored && (!Object.keys(input).length || Object.keys(input).some(key => !(GEOMETRY_FIELDS as readonly string[]).includes(key)))) return fail();
    const result: Geometry = {};
    for (const key of GEOMETRY_FIELDS) {
        if (!Object.hasOwn(input, key)) continue;
        const coordinate = input[key];
        // Source parseInt(computedStyle) can yield NaN, serialized as null. jQuery
        // .css({ field: null }) removes that inline style; do not invent a position.
        if (stored && key !== 'margin' && coordinate === null) continue;
        if (key === 'margin') {
            if (coordinate !== 'unset') return fail();
        } else if (typeof coordinate === 'number') {
            if (!Number.isFinite(coordinate) || Math.abs(coordinate) > MAX_COORDINATE) return fail();
        } else if (typeof coordinate === 'string') {
            if (coordinate !== 'auto' && coordinate !== 'unset') {
                if (coordinate.length > 64) return fail();
                const match = CSS_COORDINATE.exec(coordinate);
                if (!match || !Number.isFinite(Number(match[1])) || Math.abs(Number(match[1])) > MAX_COORDINATE) return fail();
            }
        } else return fail();
        result[key] = coordinate as number | string;
    }
    return result;
}
/** New layouts may only install panel geometry, not arbitrary CSS or object properties. */
export function validateMovingUiState(state: unknown): asserts state is Record<string, Record<string, number | string | null>> {
    const invalid = (): never => { throw new ApiError(422, 'storage', 'Invalid Moving UI preset geometry.'); };
    if (!state || typeof state !== 'object' || Array.isArray(state)) return invalid();
    const panels = Object.keys(state);
    if (panels.length > MAX_ENTRIES) invalid();
    for (const id of panels) {
        if (!id.trim() || id.length > 1024 || /[\u0000-\u001f\u007f-\u009f]/u.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) invalid();
        const item = (state as Record<string, unknown>)[id];
        geometry(item, true);
        if (Object.keys(item as object).some(key => !(GEOMETRY_FIELDS as readonly string[]).includes(key))) invalid();
    }
    project({ power_user: { movingUIState: state } });
}

function project(settings: Record<string, any>): BrowserAvatarUiSnapshot {
    const power = requireObject(settings.power_user ?? {}, 'Stored power-user settings');
    const flag = (key: string): boolean => {
        if (power[key] === undefined) return false;
        if (typeof power[key] !== 'boolean') throw new ApiError(422, 'storage', 'Stored avatar UI flags must be booleans.');
        return power[key];
    };
    const state = power.movingUIState === undefined ? {} : requireObject(power.movingUIState, 'Stored moving UI state');
    const movingUIState: Record<string, Geometry> = {};
    let count = 0;
    for (const id of Object.keys(state)) {
        if (!(id.startsWith('zoomFor_') || id === 'qr--popout')) continue;
        if (++count > MAX_ENTRIES) throw new ApiError(422, 'storage', 'Stored moving UI geometry exceeds 256 entries.');
        movingUIState[movingUiId(id, true)] = geometry(state[id], true);
    }
    const movingUI = flag('movingUI'), zoomed_avatar_magnification = flag('zoomed_avatar_magnification');
    const result = { revision: digest({ movingUI, movingUIState, zoomed_avatar_magnification }), movingUI, movingUIState, zoomed_avatar_magnification };
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_PROJECTION_BYTES) throw new ApiError(422, 'storage', 'Avatar UI projection exceeds 256 KiB.');
    return result;
}
export function readBrowserAvatarUiSnapshot(session: HeadlessSession): BrowserAvatarUiSnapshot {
    return project(readSettings(session.directories));
}
export function validateBrowserAvatarUiGeometry(args: Record<string, unknown>): void {
    if (Object.keys(args).length !== 3 || Object.keys(args).some(key => !['id', 'geometry', 'expectedRevision'].includes(key)) || typeof args.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedRevision)) {
        throw new ApiError(400, 'validation', 'Avatar geometry requires only id, geometry and a saved snapshot expectedRevision.');
    }
    movingUiId(args.id);
    geometry(args.geometry, false);
}
/** Synchronous publication; the caller fences source, settings and owner before it. */
export function saveBrowserAvatarUiGeometry(session: HeadlessSession, args: Record<string, unknown>, assertActive: () => void): BrowserAvatarUiSnapshot {
    validateBrowserAvatarUiGeometry(args);
    const settings = readSettings(session.directories);
    const before = project(settings);
    if (before.revision !== args.expectedRevision) throw new ApiError(409, 'conflict', 'Avatar UI settings changed. Read a new snapshot before saving geometry.');
    const id = args.id as string;
    const power = settings.power_user;
    const state = power.movingUIState ?? {};
    const next = { ...settings, power_user: { ...power, movingUIState: { ...state, [id]: { ...state[id], ...geometry(args.geometry, false) } } } };
    // Validate the complete prospective projection, never truncate old entries or
    // discard opaque fields to fit the bound. Native settings remain native.
    const saved = project(next);
    const expectedSettings = digest(next);
    assertActive();
    try {
        writeSettings(session.directories, next);
        assertActive();
        if (digest(readSettings(session.directories)) !== expectedSettings) throw new Error('Native settings changed during publication.');
    } catch {
        throw new ApiError(503, 'unknown', 'Avatar geometry publication could not be verified. Inspect saved settings; do not replay it.');
    }
    return saved;
}
