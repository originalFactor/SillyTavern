import type { ApiRequestInit } from "./api";
import { isRecord } from "./tavern-helper";

export type QuickReplySetLink = { set: string; isVisible: boolean };
export type QuickReplyConfig = { setList: QuickReplySetLink[] };
export type QuickReplySettings = {
  isEnabled: boolean; isCombined: boolean; isPopout: boolean; showPopoutButton: boolean;
  config: QuickReplyConfig;
  characterConfigs: Record<string, QuickReplyConfig>;
};
export type QuickReplySettingsDocument = { revision: string; settings: QuickReplySettings; warnings: string[] };
type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
export const QUICK_REPLY_SETTINGS_PATH = "/tavern-helper/quick-reply-settings";
const invalid = (): never => { throw Error("Invalid QuickReply settings. Inspect the JSON and reload server state before saving again."); };
const exactKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function assertQuickReplySettings(value: unknown): QuickReplySettings {
  if (!isRecord(value) || !exactKeys(value, ["isEnabled", "isCombined", "isPopout", "showPopoutButton", "config", "characterConfigs"]) ||
      ["isEnabled", "isCombined", "isPopout", "showPopoutButton"].some(key => typeof value[key] !== "boolean") || !isRecord(value.characterConfigs)) return invalid();
  const entries = Object.entries(value.characterConfigs);
  if (entries.length > 1024 || entries.some(([key]) => !key || key.length > 512 || /[\0/\\]/.test(key) || key === "." || key === "..")) return invalid();
  let links = 0;
  const config = (item: unknown) => {
    if (!isRecord(item) || !exactKeys(item, ["setList"]) || !Array.isArray(item.setList)) return false;
    links += item.setList.length;
    return links <= 4096 && item.setList.every(link => isRecord(link) && exactKeys(link, ["set", "isVisible"]) &&
      typeof link.set === "string" && link.set.length > 0 && link.set.length <= 256 && !link.set.includes("\0") && typeof link.isVisible === "boolean");
  };
  if (!config(value.config) || entries.some(([, item]) => !config(item))) return invalid();
  return value as QuickReplySettings;
}

export function parseQuickReplySettings(text: string): QuickReplySettings {
  if (text.length > 16 * 1024 * 1024 || new TextEncoder().encode(text).byteLength > 16 * 1024 * 1024) return invalid();
  return assertQuickReplySettings(JSON.parse(text));
}

export function assertQuickReplySettingsDocument(value: unknown): QuickReplySettingsDocument {
  if (!isRecord(value) || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision) ||
      !Array.isArray(value.warnings) || value.warnings.length > 4096 || value.warnings.some(warning => typeof warning !== "string")) return invalid();
  assertQuickReplySettings(value.settings);
  return value as QuickReplySettingsDocument;
}

export async function loadQuickReplySettings(api: Api, signal?: AbortSignal): Promise<QuickReplySettingsDocument> {
  return assertQuickReplySettingsDocument(await api(QUICK_REPLY_SETTINGS_PATH, { signal }));
}

export async function saveQuickReplySettings(api: Api, document: QuickReplySettingsDocument, settings: QuickReplySettings, signal?: AbortSignal): Promise<QuickReplySettingsDocument> {
  assertQuickReplySettingsDocument(document);
  assertQuickReplySettings(settings);
  return assertQuickReplySettingsDocument(await api(QUICK_REPLY_SETTINGS_PATH, { method: "PUT", body: JSON.stringify({ revision: document.revision, settings }), signal }));
}

export type NativeQuickReplyButton = {
  setName: string; label: string; message: string; disableSend: boolean; color: string; onlyBorderColor: boolean;
  scope: "global" | "chat" | "character"; linkIndex: number; replyIndex: number; title: string;
};
export type NativeQuickReplyButtonsDocument = { revision: string; enabled: boolean; buttons: NativeQuickReplyButton[] };
export const QUICK_REPLY_BUTTONS_PATH = "/tavern-helper/runtime/quick-reply-buttons";
const assertButton = (value: unknown): NativeQuickReplyButton => {
  if (!isRecord(value) || typeof value.setName !== "string" || typeof value.label !== "string" || typeof value.message !== "string" ||
      typeof value.disableSend !== "boolean" || typeof value.color !== "string" || typeof value.onlyBorderColor !== "boolean" ||
      !["global", "chat", "character"].includes(String(value.scope)) || typeof value.linkIndex !== "number" || !Number.isInteger(value.linkIndex) || value.linkIndex < 0 ||
      typeof value.replyIndex !== "number" || !Number.isInteger(value.replyIndex) || value.replyIndex < 0 || typeof value.title !== "string") throw Error("The server returned invalid QuickReply buttons.");
  return value as NativeQuickReplyButton;
};
export function assertNativeQuickReplyButtons(value: unknown): NativeQuickReplyButtonsDocument {
  if (!isRecord(value) || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision) || typeof value.enabled !== "boolean" ||
      !Array.isArray(value.buttons) || value.buttons.length > 4096) throw Error("The server returned invalid QuickReply buttons.");
  value.buttons.forEach(assertButton);
  return value as NativeQuickReplyButtonsDocument;
}
export async function loadNativeQuickReplyButtons(api: Api, selection: { characterId?: string; groupId?: string; chatId?: string }, signal?: AbortSignal): Promise<NativeQuickReplyButtonsDocument> {
  const query = new URLSearchParams(Object.entries(selection).filter(([, value]) => value !== undefined) as [string, string][]);
  return assertNativeQuickReplyButtons(await api(`${QUICK_REPLY_BUTTONS_PATH}?${query}`, { signal }));
}
export type NativeQuickReplyExecutionReceipt = { state: "done" | "error" | "unknown"; requestId: string; output?: string; error?: { code: string; message: string } };
export const QUICK_REPLY_EXECUTE_PATH = "/tavern-helper/runtime/quick-reply-buttons/execute";
export async function executeNativeQuickReply(api: Api, input: { requestId: string; expectedRevision: string; index: number; executionId: string }, signal?: AbortSignal): Promise<NativeQuickReplyExecutionReceipt> {
  const result = await api<unknown>(QUICK_REPLY_EXECUTE_PATH, { method: "POST", body: JSON.stringify(input), signal });
  if (!isRecord(result) || !["done", "error", "unknown"].includes(String(result.state)) || typeof result.requestId !== "string") throw Error("The server returned an invalid QuickReply execution receipt.");
  return result as NativeQuickReplyExecutionReceipt;
}
