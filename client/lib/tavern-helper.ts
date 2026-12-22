import type { ApiRequestInit } from "./api";
import { assertBrowserExecutionOwner, type BrowserExecutionOwner } from './tavern-helper-browser';
export type TavernHelperScope = "global" | "preset" | "character";
export type TavernHelperTarget =
  | { scope: "global" }
  | { scope: "preset"; presetName: string }
  | { scope: "character"; characterId: string };
export type TavernHelperSnapshot = {
  scope: TavernHelperScope;
  name: string;
  revision: string;
  data: Record<string, unknown>;
  legacyRevision?: string;
  migrationAvailable: boolean;
};
export type TavernHelperMigrationResponse = TavernHelperSnapshot & { migrated: boolean; idempotent: boolean };
export type TavernHelperSaveBody = TavernHelperTarget & { data: Record<string, unknown>; expectedRevision: string };
export type TavernHelperMigrationBody = TavernHelperTarget & { expectedRevision: string; expectedLegacyRevision: string };
export type TavernHelperRuntimeMode = "native" | "legacy" | "browser";
export type TavernHelperRuntimeSelection = { presetName?: string; characterId?: string; groupId?: string; chatId?: string; temporary?: true };
export type TavernHelperScriptState = {
  key: string;
  instanceId: string;
  id: string;
  name: string;
  scope: TavernHelperScope;
  source: string;
  state: "starting" | "running" | "failed" | "stopped";
  error?: string;
  buttons: { name: string; visible: boolean }[];
  schemas: Record<string, unknown>;
};
export type TavernHelperRuntimeStatus = {
  available: boolean;
  mode: TavernHelperRuntimeMode;
  revision: string;
  active: boolean;
  executionId?: string;
  selection: TavernHelperRuntimeSelection;
  scripts: TavernHelperScriptState[];
  diagnostics: { scriptKey?: string; message: string }[];
  browser?: BrowserExecutionOwner | null;
};

export type TavernHelperVariableType = TavernHelperScope | "chat" | "message";
export type TavernHelperVariableValidation = {
  valid: boolean;
  applied: boolean;
  issues: { path: string[]; message: string }[];
  executionId?: string;
};

export type TavernHelperScriptLogs = {
  scriptKey: string;
  logId: string;
  logs: { iframeName: string; level: "debug" | "info" | "warn" | "error"; message: string; timestamp: number }[];
};

export function assertTavernHelperScriptLogs(value: unknown): TavernHelperScriptLogs {
  if (!isRecord(value) || typeof value.scriptKey !== "string" || !value.scriptKey || value.scriptKey.length > 512 ||
      typeof value.logId !== "string" || !value.logId || value.logId.length > 128 || !Array.isArray(value.logs) || value.logs.length > 2048) {
    throw new Error("The server returned invalid script logs.");
  }
  let characters = 0;
  for (const entry of value.logs) {
    if (!isRecord(entry)) throw new Error("The server returned invalid script logs.");
    const iframeName = entry.iframeName;
    const message = entry.message;
    if (typeof iframeName !== "string" || iframeName.length > 1_048_576 || typeof message !== "string" || message.length > 2048 ||
        !["debug", "info", "warn", "error"].includes(String(entry.level)) || typeof entry.timestamp !== "number" ||
        !Number.isSafeInteger(entry.timestamp) || entry.timestamp < 0) {
      throw new Error("The server returned invalid script logs.");
    }
    characters += iframeName.length + message.length;
    if (characters > 1_048_576) throw new Error("The server returned invalid script logs.");
  }
  return value as TavernHelperScriptLogs;
}

type TavernHelperApi = <T>(path: string, init?: ApiRequestInit) => Promise<T>;

export async function loadTavernHelperScriptLogs(api: TavernHelperApi, scriptKey: string, signal?: AbortSignal): Promise<TavernHelperScriptLogs> {
  const path = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
  return assertTavernHelperScriptLogs(await api<unknown>(path, { signal }));
}

export async function clearTavernHelperScriptLogs(api: TavernHelperApi, snapshot: TavernHelperScriptLogs, signal?: AbortSignal): Promise<TavernHelperScriptLogs> {
  const path = `/tavern-helper/runtime/scripts/${encodeURIComponent(snapshot.scriptKey)}/logs`;
  const result = await api<unknown>(path, { method: "DELETE", body: JSON.stringify({ logId: snapshot.logId }), signal });
  if (!isRecord(result) || result.scriptKey !== snapshot.scriptKey || result.cleared !== true) throw new Error("The server returned an invalid script log clear result.");
  return { ...snapshot, logs: [] };
}

export function assertTavernHelperVariableValidation(value: unknown): TavernHelperVariableValidation {
  if (!isRecord(value) || typeof value.valid !== "boolean" || typeof value.applied !== "boolean" ||
      (value.executionId !== undefined && (typeof value.executionId !== "string" || !value.executionId)) ||
      !Array.isArray(value.issues) || !value.issues.every(issue => isRecord(issue) &&
        Array.isArray(issue.path) && issue.path.every(part => typeof part === "string") && typeof issue.message === "string") ||
      (!value.applied && !value.valid) || (value.applied && !value.executionId) ||
      (value.valid ? value.issues.length !== 0 : value.issues.length === 0)) {
    throw new Error("The server returned an invalid variable validation result.");
  }
  return value as TavernHelperVariableValidation;
}

function variableIssuePath(path: string[]): string {
  return path.reduce((result, part) => result + (/^[A-Za-z_$][\w$]*$/.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`), "$");
}

export async function validateTavernHelperVariables(
  api: TavernHelperApi,
  type: TavernHelperVariableType,
  variables: unknown,
  selection?: TavernHelperRuntimeSelection,
  signal?: AbortSignal,
): Promise<TavernHelperVariableValidation> {
  if (!isRecord(variables)) throw new Error("Variables must be a JSON object.");
  const runtime = assertTavernHelperRuntimeStatus(await api<unknown>("/tavern-helper/runtime", { signal }));
  signal?.throwIfAborted();
  const executionId = runtime.mode === "native" && runtime.active ? runtime.executionId : undefined;
  if (runtime.mode === "native" && runtime.active && !executionId) throw new Error("The active native runtime has no execution identity. Refresh its status before saving.");
  const result = assertTavernHelperVariableValidation(await api<unknown>("/tavern-helper/runtime/variables/validate", {
    method: "POST", body: JSON.stringify({ type, variables, selection, executionId }), signal,
  }));
  signal?.throwIfAborted();
  if (result.executionId !== executionId) throw new Error("The runtime changed during variable validation. Review its status before saving.");
  if (!result.valid) throw new Error(`Variable validation failed:\n${result.issues.map(issue => `${variableIssuePath(issue.path)}: ${issue.message}`).join("\n")}`);
  return result;
}


export type TavernHelperScriptTree = Record<string, unknown> & {
  type: "script" | "folder";
  scripts?: TavernHelperScriptTree[];
};

export function tavernHelperScriptTrees(data: Record<string, unknown>, scope: TavernHelperScope): TavernHelperScriptTree[] {
  const container = scope === "global" ? data.script : data;
  if (container === undefined) return [];
  if (!isRecord(container)) throw new Error("Script settings must be a JSON object. Use the advanced JSON view to repair them.");
  return validateScriptTrees(container.scripts ?? []);
}

function validateScriptTrees(value: unknown, insideFolder = false): TavernHelperScriptTree[] {
  if (!Array.isArray(value)) throw new Error("Script trees must be an array.");
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || (entry.type !== "script" && entry.type !== "folder")) throw new Error("Each tree entry must be a script or folder.");
    if (entry.type === "folder") {
      if (insideFolder) throw new Error("Nested folders are not supported by the script-tree contract.");
      validateScriptTrees(entry.scripts ?? [], true);
    }
    return entry as TavernHelperScriptTree;
  });
}

export function replaceTavernHelperScriptTrees(data: Record<string, unknown>, scope: TavernHelperScope, scripts: TavernHelperScriptTree[]): Record<string, unknown> {
  if (scope !== "global") return { ...data, scripts };
  const script = data.script === undefined ? {} : data.script;
  if (!isRecord(script)) throw new Error("Script settings must be a JSON object.");
  return { ...data, script: { ...script, scripts } };
}

export function parseTavernHelperScriptImport(text: string): TavernHelperScriptTree[] {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  const entries = (Array.isArray(value) ? value : [value]).map(entry => {
    if (!isRecord(entry) || !Object.hasOwn(entry, "buttons")) return entry;
    const { buttons: legacyButtons, ...fields } = entry;
    const buttons = Array.isArray(legacyButtons) && legacyButtons.every(isRecord)
      ? legacyButtons.map(button => ({ name: typeof button.name === "string" ? button.name : "", visible: typeof button.visible === "boolean" ? button.visible : true }))
      : [];
    return {
      ...fields, type: "script", enabled: typeof entry.enabled === "boolean" ? entry.enabled : false,
      name: typeof entry.name === "string" ? entry.name : "",
      content: typeof entry.content === "string" ? entry.content : "",
      info: typeof entry.info === "string" ? entry.info : "",
      data: isRecord(entry.data) ? entry.data : {},
      button: { enabled: true, buttons }, export_with: { data: true, button: true },
    };
  });
  return validateScriptTrees(entries);
}

export function appendTavernHelperScriptTrees(existing: TavernHelperScriptTree[], imported: TavernHelperScriptTree[]): TavernHelperScriptTree[] {
  return [...existing, ...imported.map(entry => ({
    ...entry, id: crypto.randomUUID(), enabled: false,
    ...(entry.type === "folder" ? { scripts: (entry.scripts ?? []).map(script => ({ ...script, id: crypto.randomUUID() })) } : {}),
  }))];
}

export function exportTavernHelperScriptTree(tree: TavernHelperScriptTree): TavernHelperScriptTree {
  if (tree.type === "folder") return { ...tree, scripts: (tree.scripts ?? []).map(exportTavernHelperScriptTree) };
  const settings = isRecord(tree.export_with) ? tree.export_with : {};
  const result = { ...tree };
  if (settings.data === false) result.data = {};
  if (settings.button === false) result.button = { ...(isRecord(tree.button) ? tree.button : {}), buttons: [] };
  return result;
}

export function exportTavernHelperScriptTrees(trees: TavernHelperScriptTree[]): TavernHelperScriptTree[] {
  return trees.map(exportTavernHelperScriptTree);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTavernHelperScope(value: unknown): value is TavernHelperScope {
  return value === "global" || value === "preset" || value === "character";
}

function isTavernHelperRuntimeSelection(value: unknown): value is TavernHelperRuntimeSelection {
  if (!isRecord(value) || Object.keys(value).some(key => !['presetName', 'characterId', 'groupId', 'chatId'].includes(key)) ||
      !Object.values(value).every(item => typeof item === 'string' && item.length > 0 && item.length <= 512)) return false;
  const characterId = typeof value.characterId === 'string';
  const groupId = typeof value.groupId === 'string';
  const chatId = typeof value.chatId === 'string';
  return !(characterId && groupId) && (!chatId || characterId || groupId) && (!groupId || chatId);
}

export function assertTavernHelperSnapshot(value: unknown): TavernHelperSnapshot {
  if (!isRecord(value) || !isTavernHelperScope(value.scope) || typeof value.name !== "string" ||
      typeof value.revision !== "string" || !isRecord(value.data) || typeof value.migrationAvailable !== "boolean" ||
      (value.legacyRevision !== undefined && typeof value.legacyRevision !== "string")) {
    throw new Error("The server returned an invalid Tavern Helper snapshot.");
  }
  return value as unknown as TavernHelperSnapshot;
}

export function assertTavernHelperMigrationResponse(value: unknown): TavernHelperMigrationResponse {
  const snapshot = assertTavernHelperSnapshot(value);
  if (!isRecord(value) || typeof value.migrated !== "boolean" || typeof value.idempotent !== "boolean") {
    throw new Error("The server returned an invalid Tavern Helper migration result.");
  }
  return { ...snapshot, migrated: value.migrated, idempotent: value.idempotent };
}

export function assertTavernHelperRuntimeStatus(value: unknown): TavernHelperRuntimeStatus {
  if (!isRecord(value) || typeof value.available !== "boolean" || (value.mode !== "native" && value.mode !== "legacy" && value.mode !== "browser") ||
      typeof value.revision !== "string" || typeof value.active !== "boolean" ||
      (value.executionId !== undefined && typeof value.executionId !== "string") || !isTavernHelperRuntimeSelection(value.selection) ||
      !Array.isArray(value.scripts) || !value.scripts.every((item: unknown) => isRecord(item) &&
        typeof item.key === "string" && typeof item.instanceId === "string" && item.instanceId.length > 0 && typeof item.id === "string" && typeof item.name === "string" &&
        isTavernHelperScope(item.scope) && typeof item.source === "string" &&
        ["starting", "running", "failed", "stopped"].includes(String(item.state)) &&
        (item.error === undefined || typeof item.error === "string") && isRecord(item.schemas) &&
        Array.isArray(item.buttons) && item.buttons.every((button: unknown) => isRecord(button) && typeof button.name === "string" && typeof button.visible === "boolean")) ||
      !Array.isArray(value.diagnostics) || !value.diagnostics.every((item: unknown) => isRecord(item) &&
        typeof item.message === "string" && (item.scriptKey === undefined || typeof item.scriptKey === "string"))) {
    throw new Error("The server returned an invalid Tavern Helper runtime status.");
  }
  if (value.mode === "browser" && value.browser !== null) assertBrowserExecutionOwner(value.browser);
  return value as unknown as TavernHelperRuntimeStatus;
}

export function parseTavernHelperData(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  } catch {
    throw new Error("Invalid JSON. Fix the document before saving.");
  }
  if (!isRecord(parsed)) throw new Error("Tavern Helper data must be a JSON object.");
  return parsed;
}
