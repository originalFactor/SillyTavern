import type { HelperScope, HelperScript } from './tavern-helper-types.js';
import type { BrowserExecutionOwner } from './tavern-helper-browser-owner.js';
export type HelperSelection = { presetName?: string; characterId?: string; groupId?: string; chatId?: string; temporary?: true };
export type HelperRuntimeScript = {
    key: string;
    scope: HelperScope;
    source: string;
    presetName?: string;
    characterId?: string;
    script: HelperScript;
};
export type HelperScriptState = {
    key: string; id: string; name: string; scope: HelperScope; source: string;
    instanceId: string;
    state: 'starting' | 'running' | 'failed' | 'stopped';
    error?: string;
    buttons: { name: string; visible: boolean }[];
    schemas: Record<string, unknown>;
};
export type HelperRuntimeStatus = {
    available: boolean;
    mode: 'native' | 'legacy' | 'browser';
    revision: string;
    active: boolean;
    executionId?: string;
    selection: HelperSelection;
    scripts: HelperScriptState[];
    diagnostics: { scriptKey?: string; message: string }[];
    browser?: BrowserExecutionOwner | null;
};
