import type { ApiRequestInit } from "./api";

export type SlashApi = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
export type SlashCatalog = {
  scriptKey: string;
  instanceId: string;
  commands: { name: string; aliases: string[] }[];
  limits: { maxInputLength: number; maxOutputLength: number; maxActive: number; maxRecords: number; retainedCharacters: number };
};
export type SlashResult = {
  interrupt: boolean;
  pipe?: string;
  isError: boolean;
  errorMessage?: string;
  isAborted: boolean;
  isQuietlyAborted: boolean;
  abortReason?: string;
  isBreak: boolean;
};
export type SlashIdentity = { scriptKey: string; instanceId: string; commandId: string };
export type SlashSnapshot = SlashIdentity & {
  status: "running" | "cancelling" | "done" | "error" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  effectsMayBePartial: boolean;
  result?: SlashResult;
  error?: { code: "execution"; message: string };
};
export type SlashAdmission = SlashSnapshot & { admitted: boolean };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, maximum = 128): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}
function invalid(): never { throw Error("The server returned an invalid native Slash response. Inspect the outcome before executing another command."); }
function identity(value: Record<string, unknown>) {
  if (!text(value.scriptKey, 512) || !text(value.instanceId) || !text(value.commandId) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value.commandId)) invalid();
}
function sameIdentity(value: SlashSnapshot, expected: SlashIdentity) {
  if (value.scriptKey !== expected.scriptKey || value.instanceId !== expected.instanceId || value.commandId !== expected.commandId) invalid();
  return value;
}
export function assertSlashCatalog(value: unknown): SlashCatalog {
  if (!object(value) || !text(value.scriptKey, 512) || !text(value.instanceId) || !Array.isArray(value.commands) || value.commands.length > 1024 || !object(value.limits)) invalid();
  const names = new Set<string>();
  for (const command of value.commands) {
    if (!object(command) || !text(command.name) || !Array.isArray(command.aliases) || command.aliases.length > 32 || command.aliases.some(alias => !text(alias))) invalid();
    for (const name of [command.name, ...command.aliases]) {
      if (names.has(name)) invalid();
      names.add(name);
    }
  }
  for (const key of ["maxInputLength", "maxOutputLength", "maxActive", "maxRecords", "retainedCharacters"]) {
    const limit = value.limits[key];
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0 || limit > 8_388_608) invalid();
  }
  if ((value.limits.maxInputLength as number) > 262_144 || (value.limits.maxOutputLength as number) > 1_048_576) invalid();
  return value as SlashCatalog;
}
export function assertSlashSnapshot(value: unknown): SlashSnapshot {
  if (!object(value)) invalid();
  identity(value);
  if (!["running", "cancelling", "done", "error", "cancelled"].includes(String(value.status)) || typeof value.effectsMayBePartial !== "boolean" || typeof value.startedAt !== "number" || !Number.isSafeInteger(value.startedAt) || value.startedAt < 0) invalid();
  if (value.finishedAt !== undefined && (typeof value.finishedAt !== "number" || !Number.isSafeInteger(value.finishedAt) || value.finishedAt < value.startedAt)) invalid();
  if (value.result !== undefined) {
    const result = value.result;
    if (!object(result)) invalid();
    for (const key of ["interrupt", "isError", "isAborted", "isQuietlyAborted", "isBreak"]) if (typeof result[key] !== "boolean") invalid();
    let characters = 0;
    for (const key of ["pipe", "errorMessage", "abortReason"]) {
      const field = result[key];
      if (field === undefined) continue;
      if (typeof field !== "string") invalid();
      characters += field.length;
    }
    if (characters > 1_048_576) invalid();
  }
  if (value.error !== undefined && (!object(value.error) || value.error.code !== "execution" || !text(value.error.message, 4096))) invalid();
  const terminal = value.status === "done" || value.status === "error" || value.status === "cancelled";
  if (terminal && value.finishedAt === undefined) invalid();
  if (value.status === "done" && (!object(value.result) || value.result.isError !== false || value.result.isAborted !== false || value.effectsMayBePartial !== false)) invalid();
  if (value.status === "error" && value.error === undefined && (!object(value.result) || value.result.isError !== true)) invalid();
  if ((value.status === "error" || value.status === "cancelled") && value.effectsMayBePartial !== true) invalid();
  return value as SlashSnapshot;
}
export const slashTerminal = (snapshot: SlashSnapshot) => ["done", "error", "cancelled"].includes(snapshot.status);
function slashPath(scriptKey: string) {
  if (!text(scriptKey, 512)) throw Error("Inspect an active native script before using Slash commands.");
  return `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/slash`;
}
export async function loadSlashCatalog(api: SlashApi, scriptKey: string, signal?: AbortSignal): Promise<SlashCatalog> {
  const result = assertSlashCatalog(await api<unknown>(slashPath(scriptKey), { signal }));
  if (result.scriptKey !== scriptKey) invalid();
  return result;
}
export type SlashConnectionApproval = { selector: "api" | "model" | "endpoint"; target: string; expectedActiveRevision: string; confirm: true };
export async function executeSlashCommand(api: SlashApi, catalog: SlashCatalog, commandId: string, command: string, signal?: AbortSignal, connectionApproval?: SlashConnectionApproval): Promise<SlashAdmission> {
  const expected = { scriptKey: catalog.scriptKey, instanceId: catalog.instanceId, commandId };
  identity(expected);
  if (typeof command !== "string" || !command.trim() || command.length > catalog.limits.maxInputLength || command.includes("\u0000")) throw Error("Slash input is empty or exceeds the inspected input limit.");
  const value = await api<unknown>(slashPath(catalog.scriptKey), { method: "POST", body: JSON.stringify({ instanceId: catalog.instanceId, commandId, command, connectionApproval }), signal });
  const result = sameIdentity(assertSlashSnapshot(value), expected);
  if (!object(value) || typeof value.admitted !== "boolean") invalid();
  return { ...result, admitted: value.admitted };
}
export async function readSlashCommand(api: SlashApi, expected: SlashIdentity, signal?: AbortSignal): Promise<SlashSnapshot> {
  identity(expected);
  const path = `${slashPath(expected.scriptKey)}/${encodeURIComponent(expected.commandId)}?instanceId=${encodeURIComponent(expected.instanceId)}`;
  return sameIdentity(assertSlashSnapshot(await api<unknown>(path, { signal })), expected);
}
export async function cancelSlashCommand(api: SlashApi, expected: SlashIdentity, signal?: AbortSignal): Promise<SlashSnapshot> {
  identity(expected);
  const path = `${slashPath(expected.scriptKey)}/${encodeURIComponent(expected.commandId)}/cancel`;
  return sameIdentity(assertSlashSnapshot(await api<unknown>(path, { method: "POST", body: JSON.stringify({ instanceId: expected.instanceId }), signal })), expected);
}
