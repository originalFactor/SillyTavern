import type { ApiRequestInit } from "./api";

type NativeTagImportPreview = { revision: string; characterName: string; mode: "all" | "existing" | "none" | "ask"; candidates: Array<{ kind: "existing" | "new" | "folder"; name: string }> };
type NativeTagImportDecision = { action: "selected" | "all" | "existing" | "none" | "cancel"; selected: number[]; remember: boolean };

export type NativeDisplaySelection = { kind: "character" | "group"; id: string; chatId: string };
export type NativeDisplayNode = { nodeId: string; index: number; messageId: number };
export type NativeDisplayView = { epoch: string; revision: string; headerPresent: boolean; nodes: NativeDisplayNode[] };
export type NativeDisplaySurfaceHandle = { surfaceId: string; epoch: string };
export type NativeDisplayNodeHandle = NativeDisplaySurfaceHandle & { nodeId: string };
export type NativeDisplayDialogOptions = {
  scroll: boolean; large: boolean; wide: boolean; wider: boolean; transparent: boolean; okButton: string;
  cancelButton?: string; tooltip?: string; header?: string;
};
export type NativeDisplayButtonLabel = { text: string; icon?: string; tooltip?: string };
export type NativeDisplayButtonsOptions = { multiple: boolean; labels: NativeDisplayButtonLabel[] };
export type NativeDisplayInputOptions = { defaultValue: string; rows: number; wide: boolean; large: boolean; okButton: string; placeholder: string; tooltip: string; submitOnEnter: boolean };
export type SourceTextAttachment = { url: string; size: number; name: string; created: number };
export type NativeDisplaySourceInput = { input: string; files?: SourceTextAttachment[] };
export type NativeDisplayRegistration = { surfaceId: string; selection: NativeDisplaySelection; expiresAt: number; pollIntervalMs: 500 };
export type NativeDisplayStatus =
  | { connected: false }
  | { connected: true; handle: NativeDisplaySurfaceHandle; selection: NativeDisplaySelection; expiresAt: number; view: NativeDisplayView };
type NativeDisplayGenerationType = "normal" | "continue";
export type NativeDisplayCommand = {
  id: string;
  action: "query" | "revealMessage" | "readText" | "writeText" | "readInput" | "takeSourceInput" | "togglePanels" | "showChatManager" | "renderPromptManager" | "previewPromptManager" | "addOneMessage" | "reloadWorldInfoEditor" | "setReasoningVisibility" | "showEmptyGroup" | "writeInput" | "sendInput" | "setSendButtonsEnabled" | "setSwipeButtonsEnabled" | "copyText" | "readClipboard" | "refresh" | "showPopup" | "showToast" | "showCharacter" | "showDialog" | "showButtons" | "showIconPicker" | "showInput" | "showTagImport";
  epoch: string;
  revision: string;
  messageId?: number;
  reasoning?: { mode: "expand" | "collapse" | "toggle"; start: number; end: number };
  editor?: { file: string; loadIfNotSelected: boolean };
  message?: { name: string; mes: string; isUser: boolean; isSystem: boolean; swipe: boolean; scroll: boolean; forceId: number; insertAfter?: number; insertBefore?: number };
  history?: "keep" | "top";
  print?: { limit: number; scroll: "none" | "start" | "end" };
  scroll?: { align: "start" | "end"; waitForFrame: boolean };
  nodeId?: string;
  text?: string;
  focus?: boolean;
  generationType?: NativeDisplayGenerationType;
  enabled?: boolean;
  controlId?: string;
  hideCounters?: boolean;
  generationId?: string;
  format?: "text" | "markdown";
  html?: string;
  title?: string;
  severity?: "info" | "success" | "warning" | "error";
  persistent?: boolean;
  loader?: { mode: "stoppable" | "static" | "none"; blocking: boolean; stopTooltip: string };
  echo?: { timeout: number; extendedTimeout: number; preventDuplicates: boolean; awaitDismissal: boolean; clickable?: true; html?: true; color?: string; cssClass?: string };
  details?: { title: string; text: string };
  dialog?: NativeDisplayDialogOptions;
  headerHtml?: string;
  buttons?: NativeDisplayButtonsOptions;
  icons?: string[][];
  input?: NativeDisplayInputOptions;
  tagImport?: NativeTagImportPreview;
  characterId?: string;
  character?: { avatar: string; name: string; card: string };
};
export type NativeDisplayPoll = { surfaceId: string; expiresAt: number; commands: NativeDisplayCommand[]; dialogCommandId?: string; retiredCommandIds?: string[] };
export type NativeDisplayState = { status: "disconnected" | "connecting" | "connected"; error: string };
export type NativeDisplayApiClient = <T>(path: string, init?: ApiRequestInit) => Promise<T>;

const ROOT = "/tavern-helper/display/surface";
const INVALID = "The native display response is invalid. Disconnect and inspect server state before reconnecting.";
const UNCERTAIN = "The native display connection was not confirmed. Inspect server state before reconnecting.";
class NativeDisplayCopyOutcomeUnknown extends Error {
  constructor() { super("The native display clipboard outcome is unknown. Inspect the clipboard before reconnecting."); }
}
class NativeDisplayClipboardReadDiscarded extends Error {
  constructor() { super("The native display clipboard read owner changed. Discard the result and reconnect explicitly; do not replay the read."); }
}
class NativeDisplaySendOutcomeUnknown extends Error {
  constructor() { super("The native display send outcome is unknown. Inspect the selected chat and managed requests before reconnecting; do not resend automatically."); }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REVISION = /^[a-f0-9]{64}$/;
const utf8 = new TextEncoder();
const SAFE_ID = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 240 && utf8.encode(value).length <= 240 && value === value.trim() && !/[\\/\x00-\x1f\x7f]/.test(value) && ![".", ".."].includes(value);

function invalid(): never { throw new Error(INVALID); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  const descriptors = Object.getOwnPropertyDescriptors(record(value));
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string" || !allowed.includes(key) || !Object.hasOwn(descriptors[key], "value")) invalid();
    result[key] = descriptors[key].value;
  }
  return result;
}
function text(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || value.length > max || (!empty && value.length === 0)) invalid();
  return value;
}
function sendText(value: unknown): string {
  const result = text(value, 65_536, true);
  if (result.trim().startsWith("/")) invalid();
  return result;
}
function bool(value: unknown): boolean { if (typeof value !== "boolean") invalid(); return value; }
function generationType(value: unknown): NativeDisplayGenerationType { if (value !== "normal" && value !== "continue") invalid(); return value; }
function uint(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) invalid();
  return value as number;
}
function uuid(value: unknown): string { const result = text(value, 36); if (!UUID.test(result)) invalid(); return result; }
function transportId(value: unknown): string { return uuid(value); }
function revision(value: unknown): string { const result = text(value, 64); if (!REVISION.test(result)) invalid(); return result; }
function expiry(value: unknown, now: number): number { const result = uint(value); if (result <= now) invalid(); return result; }
function selection(value: unknown): NativeDisplaySelection {
  const item = fields(value, ["kind", "id", "chatId"]);
  if (item.kind !== "character" && item.kind !== "group") invalid();
  const result = { kind: item.kind as NativeDisplaySelection["kind"], id: text(item.id, 256), chatId: text(item.chatId, 256) };
  if (!SAFE_ID(result.id) || !SAFE_ID(result.chatId)) invalid();
  return result;
}
function sameSelection(a: NativeDisplaySelection, b: NativeDisplaySelection): boolean { return a.kind === b.kind && a.id === b.id && a.chatId === b.chatId; }

export function parseTavernHelperDisplaySelection(value: unknown): NativeDisplaySelection { return selection(value); }

function node(value: unknown): NativeDisplayNode {
  const item = fields(value, ["nodeId", "index", "messageId"]);
  return { nodeId: uuid(item.nodeId), index: uint(item.index, 10_000), messageId: uint(item.messageId, 10_000) };
}
export function parseTavernHelperDisplayView(value: unknown): NativeDisplayView {
  const item = fields(value, ["epoch", "revision", "headerPresent", "nodes"]);
  const nodesValue = item.nodes;
  if (!Array.isArray(nodesValue) || nodesValue.length > 500) invalid();
  const nodes = nodesValue.map(node);
  const headerPresent = bool(item.headerPresent);
  const ids = new Set<string>(), indexes = new Set<number>(), messageIds = new Set<number>();
  for (const item of nodes) {
    if (ids.has(item.nodeId) || indexes.has(item.index) || messageIds.has(item.messageId)) invalid();
    if (item.messageId !== item.index - (headerPresent ? 1 : 0)) invalid();
    ids.add(item.nodeId); indexes.add(item.index); messageIds.add(item.messageId);
  }
  return { epoch: uuid(item.epoch), revision: revision(item.revision), headerPresent, nodes };
}

export function parseTavernHelperDisplayRegistration(value: unknown, expected: NativeDisplaySelection, now = Date.now()): NativeDisplayRegistration {
  const item = fields(value, ["surfaceId", "selection", "expiresAt", "pollIntervalMs"]);
  const selected = selection(item.selection);
  if (!sameSelection(selected, expected) || item.pollIntervalMs !== 500) invalid();
  return { surfaceId: transportId(item.surfaceId), selection: selected, expiresAt: expiry(item.expiresAt, now), pollIntervalMs: 500 };
}

function dialogOptions(value: unknown): NativeDisplayDialogOptions {
  const item = fields(value, ["scroll", "large", "wide", "wider", "transparent", "okButton", "cancelButton", "tooltip", "header"]);
  const result: NativeDisplayDialogOptions = { scroll: bool(item.scroll), large: bool(item.large), wide: bool(item.wide), wider: bool(item.wider), transparent: bool(item.transparent), okButton: text(item.okButton, 256, true) };
  if (Object.hasOwn(item, "cancelButton")) result.cancelButton = text(item.cancelButton, 256, true);
  if (Object.hasOwn(item, "tooltip")) result.tooltip = text(item.tooltip, 4096, true);
  if (Object.hasOwn(item, "header")) result.header = text(item.header, 8192, true);
  return result;
}
function buttonOptions(value: unknown): NativeDisplayButtonsOptions {
  const item = fields(value, ["multiple", "labels"]);
  if (!Array.isArray(item.labels) || !item.labels.length || item.labels.length > 128) invalid();
  const labels = item.labels.map(value => {
    const label = fields(value, ["text", "icon", "tooltip"]);
    const result: NativeDisplayButtonLabel = { text: text(label.text, 4096) };
    if (Object.hasOwn(label, "icon")) {
      result.icon = text(label.icon, 256, true);
      if (result.icon && !/^fa-[a-z0-9-]+(?:\s+fa-[a-z0-9-]+)*$/.test(result.icon)) invalid();
    }
    if (Object.hasOwn(label, "tooltip")) result.tooltip = text(label.tooltip, 4096, true);
    return result;
  });
  const result = { multiple: bool(item.multiple), labels };
  if (JSON.stringify(result).length > 65_536) invalid();
  return result;
}
function inputOptions(value: unknown): NativeDisplayInputOptions {
  const item = fields(value, ["defaultValue", "rows", "wide", "large", "okButton", "placeholder", "tooltip", "submitOnEnter"]);
  const result = { defaultValue: text(item.defaultValue, 65_536, true), rows: uint(item.rows, 100), wide: bool(item.wide), large: bool(item.large), okButton: text(item.okButton, 256, true), placeholder: text(item.placeholder, 4096, true), tooltip: text(item.tooltip, 4096, true), submitOnEnter: bool(item.submitOnEnter) };
  if (!result.rows || JSON.stringify(result).length > 131_072) invalid();
  return result;
}
function dataArray(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value)) invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value as object), length = descriptors.length.value;
  if (!Number.isSafeInteger(length) || length < 0 || length > max || Reflect.ownKeys(descriptors).length !== length + 1) invalid();
  const result: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || !Object.hasOwn(descriptor, "value")) invalid();
    result.push(descriptor.value);
  }
  return result;
}
function tagImportPreview(value: unknown): NativeTagImportPreview {
  const item = fields(value, ["revision", "characterName", "mode", "candidates"]);
  if (item.mode !== "all" && item.mode !== "existing" && item.mode !== "none" && item.mode !== "ask") invalid();
  const candidates = dataArray(item.candidates, 100).map<NativeTagImportPreview['candidates'][number]>(value => {
    const candidate = fields(value, ["kind", "name"]);
    if (candidate.kind !== "existing" && candidate.kind !== "new" && candidate.kind !== "folder") invalid();
    return { kind: candidate.kind, name: text(candidate.name, 65_536, true) };
  });
  const result: NativeTagImportPreview = { revision: revision(item.revision), characterName: text(item.characterName, 65_536, true), mode: item.mode, candidates };
  if (utf8.encode(JSON.stringify(result)).length > 16 * 1024 * 1024) invalid();
  return result;
}
function tagImportDecision(value: unknown, preview?: NativeTagImportPreview): NativeTagImportDecision | null {
  if (value === null) return null;
  const item = fields(value, ["action", "selected", "remember"]);
  if (item.action !== "selected" && item.action !== "all" && item.action !== "existing" && item.action !== "none" && item.action !== "cancel") invalid();
  const selected = dataArray(item.selected, preview?.candidates.length ?? 100).map(value => uint(value, (preview?.candidates.length ?? 100) - 1));
  const remember = bool(item.remember);
  if (new Set(selected).size !== selected.length || ((item.action === "none" || item.action === "cancel") && selected.length) || (item.action === "cancel" && remember)) invalid();
  if (preview && item.action === "existing" && selected.some(index => preview.candidates[index].kind === "new")) invalid();
  return { action: item.action, selected, remember };
}
function resourceId(value: unknown): string {
  const id = text(value, 256);
  if (!id.trim() || utf8.encode(id).length > 240 || !/^[\p{L}\p{N}\p{M}_\- .()]+$/u.test(id) || id.includes("..")) invalid();
  return id;
}
function characterCard(value: unknown): Record<string, unknown> {
  const card = text(value, 4 * 1024 * 1024);
  if (utf8.encode(card).length > 4 * 1024 * 1024) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(card); } catch { invalid(); }
  return record(parsed);
}
function characterDefinition(value: unknown): NonNullable<NativeDisplayCommand["character"]> {
  const item = fields(value, ["avatar", "name", "card"]);
  const avatar = text(item.avatar, 244), name = text(item.name, 4 * 1024 * 1024, true);
  if (!avatar.endsWith(".png")) invalid();
  resourceId(avatar.slice(0, -4));
  if (utf8.encode(name).length > 4 * 1024 * 1024) invalid();
  characterCard(item.card);
  return { avatar, name, card: item.card as string };
}

function iconName(value: unknown): string {
  const name = text(value, 128);
  if (!/^fa-[a-z0-9-]+$/.test(name)) invalid();
  return name;
}

function command(value: unknown): NativeDisplayCommand {
  const item = fields(value, ["id", "action", "epoch", "revision", "messageId", "message", "editor", "reasoning", "history", "print", "scroll", "nodeId", "text", "generationType", "focus", "dialog", "buttons", "icons", "input", "tagImport", "characterId", "character", "html", "headerHtml", "format", "title", "severity", "details", "persistent", "loader", "echo", "enabled", "controlId", "generationId", "hideCounters"]);
  const action = item.action;
  const allowed = action === "query" || action === "revealMessage" ? ["id", "action", "epoch", "revision", "messageId"] : action === "readText" ? ["id", "action", "epoch", "revision", "nodeId"] : action === "writeText" ? ["id", "action", "epoch", "revision", "nodeId", "text"] : action === "sendInput" ? ["id", "action", "epoch", "revision", "text", "generationType"] : action === "copyText" ? ["id", "action", "epoch", "revision", "text"] : action === "writeInput" ? ["id", "action", "epoch", "revision", "text", "focus"] : action === "showDialog" ? ["id", "action", "epoch", "revision", "text", "dialog", "html", "headerHtml"] : action === "showButtons" ? ["id", "action", "epoch", "revision", "text", "buttons", "html"] : action === "showIconPicker" ? ["id", "action", "epoch", "revision", "icons"] : action === "showInput" ? ["id", "action", "epoch", "revision", "text", "input", "html"] : action === "showTagImport" ? ["id", "action", "epoch", "revision", "tagImport"] : action === "showCharacter" ? ["id", "action", "epoch", "revision", "characterId", "character"] : action === "showToast" ? ["id", "action", "epoch", "revision", "text", "format", "html", "title", "severity", "details", "persistent"] : action === "showPopup" ? ["id", "action", "epoch", "revision", "text", "format", "html"] : action === "refresh" || action === "readInput" || action === "takeSourceInput" || action === "togglePanels" || action === "showChatManager" || action === "renderPromptManager" || action === "previewPromptManager" || action === "showEmptyGroup" || action === "readClipboard" ? ["id", "action", "epoch", "revision"] : [];
  if (action === "setReasoningVisibility") allowed.push("id", "action", "epoch", "revision", "reasoning");
  if (action === "showToast") allowed.push("loader", "echo");
  if (action === "addOneMessage") allowed.push("id", "action", "epoch", "revision", "message", "html");
  if (action === "reloadWorldInfoEditor") allowed.push("id", "action", "epoch", "revision", "editor");
  if (action === "revealMessage") allowed.push("history", "scroll");
  if (action === "refresh") allowed.push("print");
  if (action === "setSwipeButtonsEnabled") {
    fields(item, ["id", "action", "epoch", "revision", "enabled", "controlId", "hideCounters"]);
  } else if (action === "setSendButtonsEnabled") {
    fields(item, ["id", "action", "epoch", "revision", "enabled", "controlId", "generationId"]);
  } else if (!allowed.length || Object.keys(item).some(key => !allowed.includes(key))) invalid();
  const result: NativeDisplayCommand = { id: uuid(item.id), action: action as NativeDisplayCommand["action"], epoch: uuid(item.epoch), revision: revision(item.revision) };
  if (Object.hasOwn(item, "print")) {
    const { limit, scroll } = fields(item.print, ["limit", "scroll"]);
    if (scroll !== "start" && scroll !== "end" && scroll !== "none" || !uint(limit, 500)) invalid();
    result.print = { limit: limit as number, scroll };
  }
  if (Object.hasOwn(item, "scroll")) {
    const { align, waitForFrame } = fields(item.scroll, ["align", "waitForFrame"]);
    if (align !== "start" && align !== "end" || Object.hasOwn(item, "history")) invalid();
    result.scroll = { align, waitForFrame: bool(waitForFrame) };
  }
  if (action === "setSendButtonsEnabled" || action === "setSwipeButtonsEnabled") {
    result.enabled = bool(item.enabled); result.controlId = uuid(item.controlId);
    if (Object.hasOwn(item, "generationId")) { if (result.enabled) invalid(); result.generationId = uuid(item.generationId); }
    if (Object.hasOwn(item, "hideCounters")) { if (result.enabled) invalid(); result.hideCounters = bool(item.hideCounters); }
  }
  if (action === "addOneMessage") {
    const data = fields(item.message, ["name", "mes", "isUser", "isSystem", "swipe", "scroll", "forceId", "insertBefore", "insertAfter"]);
    result.message = {
      name: text(data.name, 256, true), mes: text(data.mes, 65_536, true), isUser: bool(data.isUser), isSystem: bool(data.isSystem),
      swipe: bool(data.swipe), scroll: bool(data.scroll), forceId: data.forceId === -1 ? -1 : uint(data.forceId, 10_000),
    };
    for (const key of ["insertBefore", "insertAfter"] as const) if (Object.hasOwn(data, key)) result.message[key] = uint(data[key], 10_000);
    result.html = text(item.html, 262_144, true);
  }
  if (action === "reloadWorldInfoEditor") {
    const editor = fields(item.editor, ["file", "loadIfNotSelected"]);
    const file = resourceId(editor.file);
    if (file !== file.trim() || file.endsWith(".")) invalid();
    result.editor = { file, loadIfNotSelected: bool(editor.loadIfNotSelected) };
  }
  if (action === "setReasoningVisibility") {
    const { mode, start, end } = fields(item.reasoning, ["mode", "start", "end"]);
    if (mode !== "expand" && mode !== "collapse" && mode !== "toggle") invalid();
    result.reasoning = { mode, start: uint(start, 10_000), end: uint(end, 10_000) };
    if (result.reasoning.start > result.reasoning.end) invalid();
  }
  if (action === "query" && item.messageId !== undefined) result.messageId = uint(item.messageId, 10_000);
  if (action === "revealMessage") {
    result.messageId = uint(item.messageId, 10_000);
    if (Object.hasOwn(item, "history")) {
      if (item.history !== "keep" && item.history !== "top") invalid();
      result.history = item.history;
    }
  }
  if (action === "readText" || action === "writeText") result.nodeId = uuid(item.nodeId);
  if (action === "writeText" || action === "copyText" || action === "writeInput" || action === "showPopup" || action === "showToast" || action === "showDialog" || action === "showButtons" || action === "showInput") result.text = text(item.text, 65_536, true);
  if (action === "sendInput") {
    result.text = sendText(item.text);
    result.generationType = generationType(item.generationType);
    if (result.generationType === "continue" && result.text !== "") invalid();
  }
  if (action === "showPopup" || action === "showToast") {
    if (item.format !== "text" && item.format !== "markdown") invalid();
    result.format = item.format;
    if (item.format === "markdown") result.html = text(item.html, 262_144, true);
    else if (Object.hasOwn(item, "html")) invalid();
  }
  if (action === "showToast") {
    if (Object.hasOwn(item, "persistent")) result.persistent = bool(item.persistent);
    if (Object.hasOwn(item, "title")) result.title = text(item.title, 8192, true);
    if (Object.hasOwn(item, "echo")) {
      const echo = fields(item.echo, ["timeout", "extendedTimeout", "preventDuplicates", "awaitDismissal", "clickable", "html", "color", "cssClass"]);
      if (result.format !== "text" || !Object.hasOwn(item, "severity") || ["persistent", "loader", "details"].some(key => Object.hasOwn(item, key))) invalid();
      result.echo = { timeout: uint(echo.timeout, 300_000), extendedTimeout: uint(echo.extendedTimeout, 300_000), preventDuplicates: bool(echo.preventDuplicates), awaitDismissal: bool(echo.awaitDismissal) };
      if (Object.hasOwn(echo, "clickable")) {
        if (echo.clickable !== true) invalid();
        result.echo.clickable = true;
      }
      if (Object.hasOwn(echo, "html")) {
        if (echo.html !== true) invalid();
        result.echo.html = true;
      }
      if (Object.hasOwn(echo, "color")) result.echo.color = text(echo.color, 256);
      if (Object.hasOwn(echo, "cssClass")) result.echo.cssClass = text(echo.cssClass, 256);
    }
    if (Object.hasOwn(item, "loader")) {
      const { mode, blocking, stopTooltip } = fields(item.loader, ["mode", "blocking", "stopTooltip"]);
      if ((mode !== "none" && mode !== "static" && mode !== "stoppable") || !result.persistent || result.format !== "text" || result.title === undefined || Object.hasOwn(item, "details") || Object.hasOwn(item, "severity")) invalid();
      result.loader = { mode, blocking: bool(blocking), stopTooltip: text(stopTooltip, 8192, true) };
    }
    if (Object.hasOwn(item, "details")) {
      const details = fields(item.details, ["title", "text"]);
      result.details = { title: text(details.title, 8192, true), text: text(details.text, 65_536, true) };
    }
    if (Object.hasOwn(item, "severity")) {
      if (item.severity !== "info" && item.severity !== "success" && item.severity !== "warning" && item.severity !== "error") invalid();
      result.severity = item.severity;
    }
  }
  if (action === "showDialog") {
    result.dialog = dialogOptions(item.dialog);
    result.html = text(item.html, 262_144, true);
    if (Object.hasOwn(result.dialog, "header")) result.headerHtml = text(item.headerHtml, 32_768, true);
    else if (Object.hasOwn(item, "headerHtml")) invalid();
  }
  if (action === "showButtons") {
    result.buttons = buttonOptions(item.buttons);
    result.html = text(item.html, 262_144, true);
  }
  if (action === "showIconPicker") {
    result.icons = dataArray(item.icons, 4096).map(group => {
      const aliases = dataArray(group, 32);
      if (!aliases.length) invalid();
      return aliases.map(iconName);
    });
    if (!result.icons.length) invalid();
  }
  if (action === "showInput") {
    result.input = inputOptions(item.input);
    result.html = text(item.html, 262_144, true);
  }
  if (action === "showTagImport") result.tagImport = tagImportPreview(item.tagImport);
  if (action === "showCharacter") { result.characterId = resourceId(item.characterId); result.character = characterDefinition(item.character); }
  if (Object.hasOwn(item, "focus")) result.focus = bool(item.focus);
  return result;
}
export function parseTavernHelperDisplayCommand(value: unknown): NativeDisplayCommand { return command(value); }
export function parseTavernHelperDisplayPoll(value: unknown, surfaceId: string, now = Date.now()): NativeDisplayPoll {
  const item = fields(value, ["surfaceId", "expiresAt", "commands", "dialogCommandId", "retiredCommandIds"]);
  if (item.surfaceId !== surfaceId || !Array.isArray(item.commands) || item.commands.length > 1) invalid();
  let retiredCommandIds: string[] | undefined;
  if (Object.hasOwn(item, "retiredCommandIds")) {
    if (!Array.isArray(item.retiredCommandIds) || item.retiredCommandIds.length === 0 || item.retiredCommandIds.length > 256) invalid();
    retiredCommandIds = item.retiredCommandIds.map(uuid);
  }
  return { surfaceId, expiresAt: expiry(item.expiresAt, now), commands: item.commands.map(command), ...(Object.hasOwn(item, "dialogCommandId") ? { dialogCommandId: uuid(item.dialogCommandId) } : {}), ...(retiredCommandIds ? { retiredCommandIds } : {}) };
}
export type NativeDisplaySendResult = { sent: false } | { sent: true; requestId: string };
export type NativeDisplayCommandResult = NativeDisplaySourceInput | NativeDisplaySendResult | { read: false } | { read: true; text: string } | { nodes: NativeDisplayNode[] } | { text: string } | { written: true } | { copied: true } | { refreshed: true } | { revealed: true } | { closed: true; clicked?: boolean } | { applied: true } | { matched: boolean } | { shown: true } | { closed: true; choice: 0 | 1 | null } | { closed: true; selection: number[] | null } | { closed: true; value: string | null } | { closed: true; tagImport: NativeTagImportDecision | null };
function resultFor(action: NativeDisplayCommand["action"], value: unknown, preview?: NativeTagImportPreview): NativeDisplayCommandResult {
  if (action === "takeSourceInput") {
    const item = fields(value, ["input", "files"]);
    const input = text(item.input, 65_536, true);
    if (!Object.hasOwn(item, "files")) return { input };
    let total = 0;
    const files = dataArray(item.files, 100).map(value => {
      const file = fields(value, ["url", "size", "name", "created"]);
      const url = text(file.url, 2048), name = text(file.name, 255), size = uint(file.size, 4 * 1024 * 1024), created = uint(file.created);
      if (!/^\/?users?\/files\/[A-Za-z0-9_.%~-]+$/.test(url) || /[\/\\\u0000-\u001f\u007f-\u009f]/.test(name)) invalid();
      total += size;
      if (total > 4 * 1024 * 1024) invalid();
      return { url, name, size, created };
    });
    return { input, files };
  }
  if (action === "readClipboard") {
    const item = fields(value, ["read", "text"]);
    if (item.read === false) { fields(item, ["read"]); return { read: false }; }
    if (item.read !== true) invalid();
    return { read: true, text: text(item.text, 65_536, true) };
  }
  if (action === "sendInput") {
    const item = record(value);
    if (item.sent === false) { fields(item, ["sent"]); return { sent: false }; }
    if (item.sent !== true) invalid();
    fields(item, ["sent", "requestId"]);
    return { sent: true, requestId: uuid(item.requestId) };
  }
  if (action === "query") {
    const item = fields(value, ["nodes"]);
    if (!Array.isArray(item.nodes) || item.nodes.length > 500) invalid();
    return { nodes: item.nodes.map(node) };
  }
  if (action === "readText" || action === "readInput") return { text: text(fields(value, ["text"]).text, 65_536, true) };
  if (action === "writeText" || action === "writeInput" || action === "setSendButtonsEnabled" || action === "setSwipeButtonsEnabled") { if (fields(value, ["written"]).written !== true) invalid(); return { written: true }; }
  if (action === "copyText") { if (fields(value, ["copied"]).copied !== true) invalid(); return { copied: true }; }
  if (action === "revealMessage") { if (fields(value, ["revealed"]).revealed !== true) invalid(); return { revealed: true }; }
  if (action === "showPopup") { if (fields(value, ["closed"]).closed !== true) invalid(); return { closed: true }; }
  if (action === "addOneMessage" || action === "reloadWorldInfoEditor" || action === "setReasoningVisibility") return { matched: bool(fields(value, ["matched"]).matched) };
  if (action === "togglePanels" || action === "showChatManager" || action === "renderPromptManager" || action === "previewPromptManager") { if (fields(value, ["applied"]).applied !== true) invalid(); return { applied: true }; }
  if (action === "showToast" || action === "showCharacter" || action === "showEmptyGroup") { if (fields(value, ["shown"]).shown !== true) invalid(); return { shown: true }; }
  if (action === "showDialog") {
    const item = fields(value, ["closed", "choice"]);
    if (item.closed !== true || (item.choice !== 0 && item.choice !== 1 && item.choice !== null)) invalid();
    return { closed: true, choice: item.choice };
  }
  if (action === "showButtons") {
    const item = fields(value, ["closed", "selection"]);
    if (item.closed !== true || (item.selection !== null && (!Array.isArray(item.selection) || item.selection.length > 128 || item.selection.some(index => !Number.isInteger(index) || index < 0 || index > 127) || new Set(item.selection).size !== item.selection.length))) invalid();
    return { closed: true, selection: item.selection as number[] | null };
  }
  if (action === "showIconPicker") {
    const item = fields(value, ["closed", "value"]);
    if (item.closed !== true) invalid();
    return { closed: true, value: item.value === null || item.value === "" ? item.value : iconName(item.value) };
  }
  if (action === "showInput") {
    const item = fields(value, ["closed", "value"]);
    if (item.closed !== true) invalid();
    return { closed: true, value: item.value === null ? null : text(item.value, 65_536, true) };
  }
  if (action === "showTagImport") {
    const item = fields(value, ["closed", "tagImport"]);
    if (item.closed !== true) invalid();
    return { closed: true, tagImport: tagImportDecision(item.tagImport, preview) };
  }
  if (fields(value, ["refreshed"]).refreshed !== true) invalid();
  return { refreshed: true };
}
export type NativeDisplayCommandResponse = { surfaceId: string; commandId: string; view: NativeDisplayView; result: NativeDisplayCommandResult };
export function parseTavernHelperDisplayCommandResponse(value: unknown, expectedSurfaceId?: string, expectedCommandId?: string, action?: NativeDisplayCommand["action"]): NativeDisplayCommandResponse {
  const item = fields(value, ["surfaceId", "commandId", "view", "result"]);
  const surfaceId = transportId(item.surfaceId), commandId = uuid(item.commandId);
  if ((expectedSurfaceId !== undefined && surfaceId !== expectedSurfaceId) || (expectedCommandId !== undefined && commandId !== expectedCommandId)) invalid();
  if (!action) invalid();
  return { surfaceId, commandId, view: parseTavernHelperDisplayView(item.view), result: resultFor(action, item.result) };
}
export function parseTavernHelperDisplayAcknowledgement(value: unknown): { acknowledged: true } {
  if (fields(value, ["acknowledged"]).acknowledged !== true) invalid();
  return { acknowledged: true };
}

function mountIconPicker(content: HTMLElement, icons: string[][], choose: (name: string) => void) {
  const document = content.ownerDocument;
  const search = document.createElement("input"), status = document.createElement("span");
  const grid = document.createElement("div"), more = document.createElement("button");
  search.type = "search"; search.placeholder = "Filter icons"; search.autofocus = true;
  search.setAttribute("aria-label", search.placeholder);
  status.setAttribute("role", "status");
  grid.className = "native-icon-grid";
  more.type = "button"; more.textContent = "Show more icons";
  content.append(search, status, grid, more);
  let matches = icons, shown = 0;
  const appendPage = () => {
    const end = Math.min(matches.length, shown + 96);
    const focusNext = document.activeElement === more;
    const start = shown;
    for (; shown < end; shown++) {
      const aliases = matches[shown];
      const button = document.createElement("button"), glyph = document.createElement("i");
      button.type = "button"; button.value = aliases[0];
      button.title = aliases.map(name => name.slice(3)).join(", ");
      button.setAttribute("aria-label", button.title);
      glyph.className = `fa-solid ${aliases[0]}`; glyph.setAttribute("aria-hidden", "true");
      button.append(glyph); grid.append(button);
    }
    more.hidden = shown === matches.length;
    status.textContent = shown ? `${shown} of ${matches.length}` : "No matching icons";
    if (focusNext) (grid.children[start] as HTMLButtonElement)?.focus();
  };
  const filter = () => {
    const query = search.value.toLowerCase();
    matches = query ? icons.filter(group => group.some(alias => alias.includes(query))) : icons;
    shown = 0; grid.replaceChildren(); grid.scrollTop = 0;
    appendPage();
  };
  const select = (event: MouseEvent) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("button");
    if (button?.parentElement === grid) choose(button.value);
  };
  appendPage();
  search.addEventListener("input", filter);
  more.addEventListener("click", appendPage);
  grid.addEventListener("click", select);
  return () => {
    search.removeEventListener("input", filter);
    more.removeEventListener("click", appendPage);
    grid.removeEventListener("click", select);
  };
}

export type NativeDisplayRegistry = {
  getView(): NativeDisplayView | null;
  getSelection(): NativeDisplaySelection | null;
  bindSurface(surfaceId: string): void;
  isBoundSurface(surfaceId: string): boolean;
  unbindSurface(expectedSurfaceId?: string): void;
  publish(input: { selection: NativeDisplaySelection; revision: string; headerPresent: boolean; nodes: Array<{ index: number; element: Element }> }): NativeDisplayView;
  invalidate(): void;
  query(messageId?: number): NativeDisplayNode[];
  setReasoningVisibility(handle: NativeDisplaySurfaceHandle, range: NonNullable<NativeDisplayCommand["reasoning"]>): boolean;
  read(handle: NativeDisplayNodeHandle): string;
  write(handle: NativeDisplayNodeHandle, value: string): void;
  readInput(handle: NativeDisplaySurfaceHandle): string;
  takeSourceInput(handle: NativeDisplaySurfaceHandle): NativeDisplaySourceInput;
  addOneMessage(handle: NativeDisplaySurfaceHandle, command: NativeDisplayCommand): boolean;
  showEmptyGroup(handle: NativeDisplaySurfaceHandle, command: NativeDisplayCommand): void;
  writeInput(handle: NativeDisplaySurfaceHandle, value: string, focus?: boolean): void;
  sendInput(handle: NativeDisplaySurfaceHandle, value: string, signal: AbortSignal, generationType: NativeDisplayGenerationType): Promise<NativeDisplaySendResult>;
  setButtonsEnabled(handle: NativeDisplaySurfaceHandle, command: NativeDisplayCommand): void;
  revealMessage(handle: NativeDisplaySurfaceHandle, messageId: number, signal: AbortSignal, onReveal: (messageId: number, signal: AbortSignal) => Promise<void>, history?: "keep" | "top", scroll?: NativeDisplayCommand["scroll"]): Promise<NativeDisplayView>;
  copyText(handle: NativeDisplaySurfaceHandle, value: string): Promise<void>;
  showPopup(handle: NativeDisplaySurfaceHandle, command: NativeDisplayCommand): Promise<0 | 1 | null | void | number[] | string | NativeTagImportDecision>;
  showToast(handle: NativeDisplaySurfaceHandle, command: NativeDisplayCommand): void | Promise<boolean>;
  takeLoaderStop(): string | undefined;
  takeEchoDismissal(): { commandId: string; clicked: boolean } | undefined;
  retireCommand(commandId: string): void;
  showCharacter(handle: NativeDisplaySurfaceHandle, command: NativeDisplayCommand): void;
};
export function createNativeDisplayRegistry(getContainer: () => Element | null, composer?: { getInput(): HTMLTextAreaElement | null; write(value: string): void; setSendButtonsEnabled?(enabled: boolean, signal: AbortSignal, generationId?: string): void; hideSwipeButtons?(signal: AbortSignal, hideCounters: boolean): void; send?(value: string, signal: AbortSignal, assertActive: () => void, generationType: NativeDisplayGenerationType): Promise<string> }): NativeDisplayRegistry {
  let view: NativeDisplayView | null = null;
  let selected: NativeDisplaySelection | null = null;
  let surfaceId = "";
  let entries = new Map<string, { node: NativeDisplayNode; element: Element }>();
  let viewContainer: Element | null = null, viewDocument: Document | null = null;
  let ownerVersion = 0;
  const revealAnimations = new Set<Animation>();
  let cancelPopup: (() => void) | undefined;
  let confirmedSend: { value: string; generationType: NativeDisplayGenerationType; assertActive: () => void; assertOwner: () => void } | undefined;
  const dismissToasts = new Set<() => void>();
  let lastEcho: { text: string; closed: Promise<boolean> } | undefined;
  const retireToasts = new Map<string, () => void>();
  const loaderStops = new Set<string>();
  const echoDismissals: Array<{ commandId: string; clicked: boolean }> = [];
  const blockers = new Set<string>();
  let loaderStack: HTMLElement | undefined;
  let restoreTranscript: (() => void) | undefined;
  const mountLoader = (container: Element, command: NativeDisplayCommand) => {
    const document = container.ownerDocument, { mode, stopTooltip, blocking } = command.loader!;
    if (retireToasts.has(command.id)) invalid();
    const row = document.createElement("div");
    row.className = "native-display-loader";
    row.setAttribute("role", "status");
    if (mode !== "none") {
      const content = document.createElement("div");
      if (command.title) {
        const title = document.createElement("strong");
        title.textContent = command.title;
        content.append(title);
      }
      const message = document.createElement("span");
      message.textContent = command.text!;
      content.append(message);
      row.append(content);
      if (mode === "stoppable") {
        const stop = document.createElement("button");
        stop.type = "button";
        stop.className = "secondary-btn";
        stop.title = stopTooltip;
        stop.textContent = "Stop";
        stop.addEventListener("click", () => {
          if (!row.isConnected || !retireToasts.has(command.id)) return;
          stop.disabled = true;
          loaderStops.add(command.id);
        }, { once: true });
        row.append(stop);
      }
      if (!loaderStack) {
        loaderStack = document.createElement("div");
        loaderStack.className = "native-display-loaders";
        document.body.append(loaderStack);
      }
      loaderStack.append(row);
    }
    // Only block the leased rows. Disconnect, provider consent and generation cancellation remain reachable.
    if (blocking && !blockers.size) {
      const inert = container.hasAttribute("inert");
      container.setAttribute("inert", "");
      container.classList.add("native-display-busy");
      restoreTranscript = () => {
        if (!inert) container.removeAttribute("inert");
        container.classList.remove("native-display-busy");
      };
    }
    if (blocking) blockers.add(command.id);
    retireToasts.set(command.id, () => {
      retireToasts.delete(command.id);
      loaderStops.delete(command.id);
      row.remove();
      if (loaderStack && !loaderStack.childElementCount) { loaderStack.remove(); loaderStack = undefined; }
      if (blockers.delete(command.id) && !blockers.size) { restoreTranscript?.(); restoreTranscript = undefined; }
    });
  };
  const emptyGroupRows = new Map<string, HTMLElement>();
  const transientRows = new Map<string, { id: number; row: HTMLElement; body: HTMLElement }>();
  // Keep the actual nodes (and their listeners). A later write or React publication wins over restoration.
  const swipes = new Map<Element, { original: Node[]; layers: Map<string, HTMLElement> }>();
  const retireMessage = (id: string) => {
    const added = transientRows.get(id);
    if (added) { swipes.delete(added.body); added.row.remove(); transientRows.delete(id); }
    for (const [body, state] of swipes) {
      const layer = state.layers.get(id);
      if (!layer) continue;
      state.layers.delete(id);
      if (layer.parentElement === body) {
        const previous = Array.from(state.layers.values()).at(-1);
        if (previous) body.replaceChildren(previous);
        else body.replaceChildren(...state.original);
      }
      if (!state.layers.size) swipes.delete(body);
    }
  };
  const clearMessages = () => {
    for (const [body, state] of swipes) {
      if (Array.from(state.layers.values()).some(layer => layer.parentElement === body)) body.replaceChildren(...state.original);
    }
    swipes.clear();
    for (const { row } of transientRows.values()) row.remove();
    transientRows.clear();
  };
  let dismissToastDetails: (() => void) | undefined;
  let toastStack: HTMLDivElement | undefined;
  let dismissCharacter: (() => void) | undefined;
  const controlLocks = new Map<string, { commandId: string; abort: AbortController }>();
  const releaseControls = () => { for (const lock of controlLocks.values()) lock.abort.abort(); controlLocks.clear(); };
  const retireOutput = () => { echoDismissals.length = 0; releaseControls(); clearMessages(); confirmedSend = undefined; cancelPopup?.(); dismissCharacter?.(); for (const row of emptyGroupRows.values()) row.remove(); emptyGroupRows.clear(); for (const retire of retireToasts.values()) retire(); for (const dismiss of dismissToasts) dismiss(); for (const animation of revealAnimations) animation.cancel(); revealAnimations.clear(); };
  const ensureElement = (element: Element) => {
    if (!element || element.nodeType !== 1 || typeof element.textContent !== "string" || element.isConnected !== true) invalid();
    const container = getContainer();
    if (!container || typeof container.contains !== "function" || !container.contains(element)) invalid();
  };
  const current = (handle: NativeDisplayNodeHandle) => {
    if (!view || handle.epoch !== view.epoch) throw new Error("The native display node is stale. Refresh the transcript before continuing.");
    const entry = entries.get(handle.nodeId);
    if (!entry || !surfaceId || handle.surfaceId !== surfaceId) throw new Error("The native display node is no longer available.");
    ensureElement(entry.element);
    return entry;
  };
  const currentInput = (handle: NativeDisplaySurfaceHandle) => {
    if (!view || handle.epoch !== view.epoch) throw new Error("The native display surface is stale. Refresh the transcript before continuing.");
    if (!surfaceId || handle.surfaceId !== surfaceId) throw new Error("The native display surface is no longer available.");
    const container = getContainer(), input = composer?.getInput();
    const document = container?.ownerDocument;
    if (!container?.isConnected || !document?.defaultView || !input || !(input instanceof document.defaultView.HTMLTextAreaElement) || input.ownerDocument !== document || !input.isConnected || input.disabled || input.matches(":disabled")) throw new Error("The native display composer is not currently available.");
    return input;
  };
  return {
    getView: () => view ? structuredClone(view) : null,
    getSelection: () => selected ? { ...selected } : null,
    bindSurface(nextSurfaceId) { const next = transportId(nextSurfaceId); if (surfaceId !== next) { ownerVersion++; retireOutput(); } surfaceId = next; },
    isBoundSurface: expectedSurfaceId => surfaceId !== "" && surfaceId === expectedSurfaceId,
    unbindSurface(expectedSurfaceId) { if (expectedSurfaceId === undefined || surfaceId === expectedSurfaceId) { ownerVersion++; retireOutput(); surfaceId = ""; } },
    publish(input) {
      const nextSelection = selection(input.selection);
      const nextRevision = revision(input.revision);
      const rows = input.nodes;
      if (!Array.isArray(rows) || rows.length > 500 || typeof input.headerPresent !== "boolean") invalid();
      const nextEntries = new Map<string, { node: NativeDisplayNode; element: Element }>();
      const nextNodes: NativeDisplayNode[] = [];
      const indexes = new Set<number>(), messageIds = new Set<number>();
      for (const row of rows) {
        if (!Number.isSafeInteger(row.index) || row.index < 0 || row.index > 10_000 || indexes.has(row.index)) invalid();
        ensureElement(row.element);
        const nodeValue = { nodeId: createUuid(), index: row.index, messageId: row.index - (input.headerPresent ? 1 : 0) };
        if (nodeValue.messageId < 0 || messageIds.has(nodeValue.messageId)) invalid();
        indexes.add(row.index); messageIds.add(nodeValue.messageId);
        nextNodes.push(nodeValue); nextEntries.set(nodeValue.nodeId, { node: nodeValue, element: row.element });
      }
      if (!selected || !sameSelection(selected, nextSelection) || view?.revision !== nextRevision || view?.headerPresent !== input.headerPresent) ownerVersion++;
      retireOutput();
      view = { epoch: createUuid(), revision: nextRevision, headerPresent: input.headerPresent, nodes: nextNodes };
      entries = nextEntries;
      selected = nextSelection;
      viewContainer = getContainer(); viewDocument = viewContainer!.ownerDocument;
      return structuredClone(view);
    },
    invalidate() { ownerVersion++; retireOutput(); view = null; selected = null; entries = new Map(); viewContainer = null; viewDocument = null; },
    query(messageId) {
      if (!view || !surfaceId) throw new Error("The native display surface is not currently bound to a transcript view.");
      if (messageId !== undefined && (!Number.isSafeInteger(messageId) || messageId < 0 || messageId > 10_000)) throw new Error("Invalid native display message id.");
      const nodes = messageId === undefined ? view.nodes : view.nodes.filter(item => item.messageId === messageId);
      for (const nodeValue of nodes) {
        const entry = entries.get(nodeValue.nodeId);
        if (!entry) throw new Error("The native display node is no longer available.");
        ensureElement(entry.element);
      }
      return nodes.map(node => ({ ...node }));
    },
    setReasoningVisibility(handle, { mode, start, end }) {
      if (!view || handle.epoch !== view.epoch || !surfaceId || handle.surfaceId !== surfaceId) throw new Error("The native display surface is stale.");
      const targets: HTMLDetailsElement[] = [];
      for (const { node, element } of entries.values()) {
        if (node.messageId < start || node.messageId > end) continue;
        ensureElement(element);
        // Only a direct sibling rendered by the transcript, never stored reasoning or nested message markup.
        const block = element.parentElement?.querySelector<HTMLDetailsElement>(":scope > details[data-display-reasoning]");
        if (block) targets.push(block);
      }
      for (const block of targets) {
        if (mode === "collapse" || (mode === "toggle" && block.open)) block.open = false;
        else if (block.dataset.hasContent === "true") block.open = true;
      }
      return targets.length > 0;
    },
    read(handle) {
      const value = current(handle).element.textContent ?? "";
      if (value.length > 65_536) throw new Error("The native display text exceeds the 65536 UTF-16 character limit.");
      return value;
    },
    write(handle, value) {
      text(value, 65_536, true);
      const entry = current(handle);
      swipes.delete(entry.element);
      entry.element.textContent = value;
      if ((entry.element.textContent ?? "") !== value) throw new Error("The native display text could not be written.");
    },
    async revealMessage(handle, messageId, signal, onReveal, history, scroll) {
      uint(messageId, 10_000);
      const before = view, owner = selected, container = viewContainer, document = viewDocument, version = ownerVersion;
      const assertOwner = () => {
        if (signal.aborted || version !== ownerVersion || !before || !owner || !view || !selected || !sameSelection(owner, selected) || !surfaceId || surfaceId !== handle.surfaceId || !container?.isConnected || getContainer() !== container || container.ownerDocument !== document || !document?.defaultView || viewContainer !== container || viewDocument !== document) throw new Error("The native display reveal owner changed or was aborted.");
        if (view.revision !== before.revision || view.headerPresent !== before.headerPresent) throw new Error("The transcript changed during message reveal.");
        for (const entry of entries.values()) { ensureElement(entry.element); if (entry.element.ownerDocument !== document) invalid(); }
      };
      assertOwner();
      if (handle.epoch !== before!.epoch) throw new Error("The native display reveal targets a stale surface.");
      if (scroll) {
        if (before!.nodes.at(-1)?.messageId !== messageId) throw Error("The requested message is not the last mounted row.");
        if (scroll.waitForFrame) await waitForAbort(new Promise<void>(resolve => document!.defaultView!.requestAnimationFrame(() => resolve())), signal);
        assertOwner();
        if (view !== before) throw Error("The page changed while waiting to scroll.");
      }
      const missing = !before!.nodes.some(node => node.messageId === messageId);
      if (missing) {
        await waitForAbort(onReveal(messageId, signal), signal);
        assertOwner();
        if (view!.epoch === before!.epoch) throw new Error("Message reveal completed without committing a new display view.");
      }
      assertOwner();
      const node = view!.nodes.find(node => node.messageId === messageId);
      if (!node) throw new Error("The requested message was not committed to the native display.");
      const entry = current({ surfaceId: handle.surfaceId, epoch: view!.epoch, nodeId: node.nodeId });
      if (history || scroll) {
        if (history) {
          const ids = new Set(view!.nodes.map(node => node.messageId));
          const end = Math.max(messageId, ...before!.nodes.map(node => node.messageId));
          for (let id = messageId; id <= end; id++) if (!ids.has(id)) throw Error("An earlier message was not mounted.");
        }
        if (history === "top" || scroll) {
          const row = entry.element.closest(".transcript-row");
          if (!row || !container!.contains(row)) throw Error("The first history row is unavailable.");
          row.scrollIntoView({ behavior: "instant", block: scroll?.align ?? "start" });
          assertOwner();
          if (!row.isConnected || entry.element.closest(".transcript-row") !== row || (scroll && view !== before)) throw Error("The view changed during scrolling.");
        }
        return structuredClone(view!);
      }
      const row = entry.element.closest(".transcript-row");
      if (!row || row.ownerDocument !== document || !container!.contains(row) || typeof row.scrollIntoView !== "function" || typeof row.animate !== "function") throw new Error("The native message row cannot be revealed.");
      const committedEpoch = view!.epoch;
      row.scrollIntoView({ behavior: "smooth", block: "start" });
      assertOwner();
      if (view!.epoch !== committedEpoch || entry.element.closest(".transcript-row") !== row || !row.isConnected || !container!.contains(row)) throw new Error("The native message row changed during scrolling.");
      const highlight = { boxShadow: "0 0 0 2px var(--accent)" };
      const animation = row.animate([highlight, highlight], { duration: 2_000 });
      revealAnimations.add(animation);
      animation.onfinish = animation.oncancel = () => { revealAnimations.delete(animation); };
      assertOwner();
      if (view!.epoch !== committedEpoch || entry.element.closest(".transcript-row") !== row || !row.isConnected || !container!.contains(row)) throw new Error("The native message row changed during highlighting.");
      return structuredClone(view!);
    },
    readInput(handle) {
      return text(currentInput(handle).value, 65_536, true);
    },
    takeSourceInput(handle) {
      const input = currentInput(handle), value = text(input.value, 65_536, true);
      // The native Conversation composer is text-only. Do not silently consume
      // a selected file if a client adds attachment controls without an uploader.
      const controls = input.closest(".generation-composer")?.querySelectorAll<HTMLInputElement>('input[type="file"]');
      if (controls && Array.from(controls).some(control => control.files?.length)) throw new Error("This native composer cannot hand off pending attachments. Keep the draft and use a managed attachment uploader.");
      // Capture and clear in one synchronous turn. No await can erase a newer
      // user draft; input listeners run only after controlled state is updated.
      input.value = "";
      composer!.write("");
      input.dispatchEvent(new input.ownerDocument.defaultView!.Event("input", { bubbles: true }));
      if (currentInput(handle) !== input) throw new Error("The native source input owner changed during capture; do not replay.");
      return { input: value };
    },
    addOneMessage(handle, value) {
      const command = parseTavernHelperDisplayCommand(value), container = getContainer();
      if (!view || handle.epoch !== view.epoch || !surfaceId || handle.surfaceId !== surfaceId || command.action !== "addOneMessage" || command.epoch !== view.epoch || command.revision !== view.revision || container !== viewContainer || !container?.isConnected || container.ownerDocument !== viewDocument) throw Error("The message targets a stale display.");
      const document = container.ownerDocument, message = command.message!;
      const { forceId, insertAfter, insertBefore, swipe } = message;
      const target = swipe ? forceId : insertAfter ?? insertBefore;
      const matches: { row: Element; body: Element }[] = [];
      if (target !== undefined) {
        for (const { node, element } of entries.values()) {
          if (node.messageId !== target) continue;
          ensureElement(element);
          const row = element.closest(".transcript-row");
          if (!row || row.parentElement !== container) invalid();
          matches.push({ row, body: element });
        }
        for (const item of transientRows.values()) if (item.id === target && item.row.parentElement === container) matches.push(item);
        if (!matches.length) return false;
      }
      const content = document.createElement("div");
      content.className = "message-markdown";
      appendNativeHtml(content, command.html!);
      if (swipe) {
        for (const { body } of matches) {
          let state = swipes.get(body);
          if (!state) {
            state = { original: Array.from(body.childNodes), layers: new Map() };
            swipes.set(body, state);
          }
          const layer = body === matches[0].body ? content : content.cloneNode(true) as HTMLElement;
          state.layers.set(command.id, layer);
          body.replaceChildren(layer);
        }
      } else {
        const row = document.createElement("article"), header = document.createElement("div"), name = document.createElement("strong"), label = document.createElement("span");
        row.className = "transcript-row native-display-message";
        row.classList.toggle("user-message", message.isUser);
        row.classList.toggle("system-message", message.isSystem);
        row.dataset.messageId = String(forceId);
        header.className = "resource-actions";
        name.textContent = message.name;
        label.className = "resource-help";
        label.textContent = document.documentElement.lang?.startsWith("zh") ? "仅显示" : "Display only";
        header.append(name, label);
        content.classList.add("message-text");
        row.append(header, content);
        // Never register synthetic rows as committed nodes or expose transcript mutation controls.
        if (insertAfter !== undefined) matches[0].row.after(row);
        else if (insertBefore !== undefined) matches[0].row.before(row);
        else container.append(row);
        transientRows.set(command.id, { id: forceId, row, body: content });
      }
      if (!insertAfter && !insertBefore && message.scroll) {
        const before = view;
        document.defaultView?.requestAnimationFrame(() => {
          if (view === before && surfaceId === handle.surfaceId && container.isConnected && (transientRows.has(command.id) || matches.some(({ body }) => swipes.get(body)?.layers.has(command.id)))) container.lastElementChild?.scrollIntoView({ block: "end" });
        });
      }
      return true;
    },
    showEmptyGroup(handle, value) {
      const command = parseTavernHelperDisplayCommand(value), container = getContainer();
      if (!view || handle.epoch !== view.epoch || !surfaceId || handle.surfaceId !== surfaceId || selected?.kind !== "group" || command.action !== "showEmptyGroup" || command.epoch !== view.epoch || command.revision !== view.revision || container !== viewContainer || !container?.isConnected || container.ownerDocument !== viewDocument) throw new Error("The native empty group output targets a stale group surface.");
      const document = container.ownerDocument, row = document.createElement("article"), content = document.createElement("div"), hint = document.createElement("b");
      row.className = "transcript-row system-message smallSysMes native-display-empty-group";
      row.dataset.type = "empty"; row.dataset.isSystem = "true"; row.dataset.isSmallSys = "true"; row.dataset.swipeable = "false";
      row.setAttribute("role", "status");
      content.className = "resource-help";
      hint.textContent = "Hint:";
      content.append("No one hears you. ", hint, " add more members to the group!");
      row.append(content);
      // Local output never joins the committed message/node inventory.
      container.append(row);
      if (!row.isConnected || row.parentElement !== container) { row.remove(); throw new Error("The native empty group output could not be mounted."); }
      emptyGroupRows.set(command.id, row);
    },
    writeInput(handle, value, focus = false) {
      text(value, 65_536, true);
      bool(focus);
      const input = currentInput(handle);
      // React tracks this property assignment, so the input event notifies
      // listeners without repeating the adapter's controlled-state update.
      input.value = value;
      composer!.write(input.value);
      input.dispatchEvent(new input.ownerDocument.defaultView!.Event("input", { bubbles: true }));
      if (currentInput(handle) !== input) throw new Error("The native display composer changed during the write.");
      if (focus) {
        input.focus();
        if (currentInput(handle) !== input || input.ownerDocument.activeElement !== input) throw new Error("The native display composer could not retain focus after the write.");
      }
    },
    setButtonsEnabled(handle, value) {
      if (!view || handle.epoch !== view.epoch || !surfaceId || handle.surfaceId !== surfaceId || !getContainer()?.isConnected) throw new Error("The native controls target a stale surface.");
      const command = parseTavernHelperDisplayCommand(value);
      if (command.epoch !== view.epoch || command.revision !== view.revision || !composer) throw new Error("The native controls are unavailable.");
      if (command.action !== "setSendButtonsEnabled" && command.action !== "setSwipeButtonsEnabled") invalid();
      const key = `${command.action}:${command.controlId}`;
      const previous = controlLocks.get(key);
      if (command.enabled) { previous?.abort.abort(); controlLocks.delete(key); return; }
      const abort = new AbortController();
      try {
        if (command.action === "setSwipeButtonsEnabled") {
          if (!composer.hideSwipeButtons) throw new Error("The native swipe controls are unavailable.");
          composer.hideSwipeButtons(abort.signal, command.hideCounters === true);
        } else {
          if (!composer.setSendButtonsEnabled) throw new Error("The native send controls are unavailable.");
          composer.setSendButtonsEnabled(false, abort.signal, command.generationId);
        }
      }
      catch (error) { abort.abort(); throw error; }
      previous?.abort.abort(); controlLocks.set(key, { commandId: command.id, abort });
    },
    async sendInput(handle, value, signal, requestedGenerationType) {
      sendText(value);
      const consent = confirmedSend;
      confirmedSend = undefined;
      if (!consent || consent.value !== value || consent.generationType !== requestedGenerationType) throw new Error("Sending a script message requires fresh confirmation.");
      const assertActive = () => {
        if (signal.aborted) throw new Error("The native display send was aborted before dispatch.");
        consent.assertActive();
        if (currentInput(handle).value !== value) throw new Error("The native display composer changed before sending.");
      };
      assertActive();
      if (!composer?.send) throw new Error("This client does not support confirmed native display sending.");
      try {
        const requestId = uuid(await composer.send(value, signal, assertActive, consent.generationType));
        if (signal.aborted) throw new NativeDisplaySendOutcomeUnknown();
        consent.assertOwner();
        return { sent: true, requestId };
      } catch { throw new NativeDisplaySendOutcomeUnknown(); }
    },
    showPopup(handle, command) {
      if (!view || handle.epoch !== view.epoch || !surfaceId || handle.surfaceId !== surfaceId) throw new Error("The native display popup targets a stale surface.");
      const popup = parseTavernHelperDisplayCommand(command);
      if ((popup.action !== "showPopup" && popup.action !== "showDialog" && popup.action !== "showButtons" && popup.action !== "showIconPicker" && popup.action !== "showInput" && popup.action !== "showTagImport" && popup.action !== "sendInput" && popup.action !== "readClipboard") || popup.epoch !== view.epoch || popup.revision !== view.revision || cancelPopup) invalid();
      confirmedSend = undefined;
      const container = getContainer();
      if (!container?.isConnected) invalid();
      const sending = popup.action === "sendInput";
      const readingClipboard = popup.action === "readClipboard";
      const continuing = sending && popup.generationType === "continue";
      const sendInput = sending ? currentInput(handle) : undefined;
      const sendView = view, sendSelection = selected;
      const assertSendOwner = () => {
        if (view !== sendView || selected !== sendSelection || surfaceId !== handle.surfaceId || getContainer() !== container || !container.isConnected) throw new Error("The native display send owner or selected chat changed.");
      };
      const assertSend = () => {
        assertSendOwner();
        if (currentInput(handle) !== sendInput || sendInput!.value !== popup.text) throw new Error("The native display composer changed before confirmation.");
      };
      if (sending) {
        assertSend();
        if (!composer?.send) throw new Error("This client does not support confirmed native display sending.");
      }
      const document = container.ownerDocument;
      const dialog = document.createElement("dialog");
      if (typeof dialog.showModal !== "function") throw new Error("This client does not support native dialogs.");
      dialog.className = readingClipboard ? "native-display-popup native-display-clipboard-dialog" : sending ? "native-display-popup native-display-send-dialog" : "native-display-popup";
      const heading = document.createElement("h2"), content = document.createElement("div"), close = document.createElement("button");
      heading.id = `native-popup-${createUuid()}`;
      if (readingClipboard) heading.textContent = "Read clipboard for script?";
      else if (sending) heading.textContent = continuing ? "Continue script response?" : "Send script message?";
      else if (popup.icons) heading.textContent = "Choose an icon";
      else {
        if (popup.headerHtml !== undefined) appendNativeHtml(heading, popup.headerHtml);
        if (!heading.textContent) heading.textContent = popup.tagImport ? `Import tags for ${popup.tagImport.characterName}` : popup.input ? "Script input" : "Script output";
      }
      dialog.setAttribute("aria-labelledby", heading.id);
      dialog.setAttribute("aria-modal", "true");
      content.className = "native-display-popup-content";
      if (readingClipboard) {
        const warning = document.createElement("p");
        warning.textContent = "Your current clipboard text will be sent to this script and its backend. It may include passwords, personal information, or other sensitive data. Read only if you trust this script.";
        content.append(warning);
      } else if (sending) {
        const warning = document.createElement("p"), preview = document.createElement("pre");
        warning.textContent = continuing ? "This continues the last character response in the selected chat using the configured provider and may incur charges. Confirm only if you want to continue this response." : "This sends a message in the selected chat to the configured provider and may incur charges. Confirm only if you want to send this message.";
        preview.className = "native-display-popup-text";
        preview.textContent = popup.text!;
        content.append(warning, preview);
      } else if (!popup.tagImport && !popup.icons) appendNativeOutput(content, popup);
      close.type = "button";
      close.textContent = popup.icons ? "No Icon" : readingClipboard ? "Read clipboard" : popup.tagImport ? "Import" : sending ? continuing ? "Continue response" : "Send message" : popup.buttons ? (popup.buttons.multiple ? "OK" : "Cancel") : popup.input ? popup.input.okButton || "Save" : popup.dialog?.okButton ?? "Close";
      close.setAttribute("aria-label", close.textContent || "OK");
      close.autofocus = !readingClipboard && !sending && !popup.icons && !popup.input && !popup.tagImport;
      const cancelButton = readingClipboard || sending || popup.icons || popup.input || popup.tagImport || popup.dialog?.cancelButton ? document.createElement("button") : undefined;
      if (readingClipboard || sending || popup.dialog || popup.buttons || popup.icons || popup.input || popup.tagImport) {
        const controls = document.createElement("div");
        controls.className = "native-display-popup-actions";
        if (cancelButton) { cancelButton.type = "button"; cancelButton.textContent = readingClipboard || sending || popup.icons || popup.input || popup.tagImport ? "Cancel" : popup.dialog!.cancelButton!; cancelButton.autofocus = readingClipboard || sending; controls.append(cancelButton); }
        controls.append(close);
        dialog.append(heading, content, controls);
        dialog.classList.add("native-display-result-dialog");
        if (popup.dialog) {
          for (const flag of ["large", "wide", "wider", "transparent"] as const) if (popup.dialog[flag]) dialog.classList.add(`native-display-popup-${flag}`);
          if (!popup.dialog.scroll) dialog.classList.add("native-display-popup-no-scroll");
          if (popup.dialog.tooltip !== undefined) content.title = popup.dialog.tooltip;
        }
        if (popup.input) for (const flag of ["large", "wide"] as const) if (popup.input[flag]) dialog.classList.add(`native-display-popup-${flag}`);
      } else dialog.append(heading, content, close);
      const buttonIndexes = new Set<number>();
      let buttonSelection: number[] | null = null;
      const choices: Array<{ button: HTMLButtonElement; click: () => void }> = [];
      if (popup.buttons) {
        dialog.classList.add("native-display-buttons-dialog");
        const list = document.createElement("div");
        list.className = "native-display-button-options";
        list.setAttribute("role", "group");
        list.setAttribute("aria-label", popup.buttons.multiple ? "Select options, then confirm" : "Choose an option");
        for (const [index, label] of popup.buttons.labels.entries()) {
          const button = document.createElement("button");
          button.type = "button";
          button.autofocus = false;
          if (label.tooltip !== undefined) button.title = label.tooltip;
          if (label.icon) {
            const icon = document.createElement("i");
            icon.className = `native-display-choice-icon fa-solid ${label.icon}`;
            icon.setAttribute("aria-hidden", "true");
            button.append(icon);
          }
          const caption = document.createElement("span");
          caption.textContent = label.text;
          button.append(caption);
          if (popup.buttons.multiple) button.setAttribute("aria-pressed", "false");
          const click = () => {
            if (popup.buttons!.multiple) {
              if (buttonIndexes.has(index)) buttonIndexes.delete(index); else buttonIndexes.add(index);
              button.setAttribute("aria-pressed", String(buttonIndexes.has(index)));
            } else { buttonSelection = [index]; dialog.close(); }
          };
          button.addEventListener("click", click);
          choices.push({ button, click });
          list.append(button);
        }
        content.append(list);
      }
      const input = popup.input ? document.createElement("textarea") : undefined;
      if (input) {
        dialog.classList.add("native-display-input-dialog");
        input.className = "native-display-input-field";
        input.setAttribute("aria-label", "Script input");
        input.value = popup.input!.defaultValue;
        input.rows = popup.input!.rows;
        input.maxLength = 65_536;
        input.placeholder = popup.input!.placeholder;
        input.title = popup.input!.tooltip;
        input.autofocus = true;
        content.append(input);
      }
      const tagCheckboxes: HTMLInputElement[] = [];
      const remember = popup.tagImport ? document.createElement("input") : undefined;
      let tagDecision: NativeTagImportDecision | null = null;
      if (popup.tagImport && remember) {
        dialog.classList.add("native-display-tag-import-dialog");
        for (const [kind, title] of [["existing", "Existing tags"], ["new", "New tags"], ["folder", "Folder tags"]] as const) {
          const group = document.createElement("fieldset"), legend = document.createElement("legend");
          legend.textContent = title; group.append(legend);
          for (const [index, candidate] of popup.tagImport.candidates.entries()) {
            if (candidate.kind !== kind) continue;
            const label = document.createElement("label"), checkbox = document.createElement("input"), caption = document.createElement("span");
            checkbox.type = "checkbox"; checkbox.checked = true; checkbox.dataset.tagIndex = String(index);
            caption.textContent = candidate.name;
            label.append(checkbox, caption); group.append(label); tagCheckboxes[index] = checkbox;
          }
          if (group.childElementCount > 1) content.append(group);
        }
        if (!tagCheckboxes.length) { const empty = document.createElement("p"); empty.textContent = "No tags to import."; content.append(empty); }
        const label = document.createElement("label"), caption = document.createElement("span");
        remember.type = "checkbox"; remember.checked = false; remember.name = "remember-tag-import";
        caption.textContent = "Remember my choice"; label.className = "native-display-tag-import-remember";
        label.append(remember, caption); content.append(label);
      }
      return new Promise<0 | 1 | null | void | number[] | string | NativeTagImportDecision>((resolve, reject) => {
        let choice: 0 | 1 | null = null;
        let inputValue: string | null = null;
        if (popup.icons) dialog.classList.add("native-display-icon-dialog");
        const unmountPicker = popup.icons && mountIconPicker(content, popup.icons, name => { inputValue = name; dialog.close(); });
        let clipboardPending = false;
        let clipboardValue: string | null = null;
        const ownerWindow = document.defaultView;
        const assertClipboardOwner = () => {
          if (view !== sendView || selected !== sendSelection || surfaceId !== handle.surfaceId || getContainer() !== container || !container.isConnected || document.defaultView !== ownerWindow || cancelPopup !== cancel || !dialog.open || !dialog.isConnected || dialog.ownerDocument !== document || dialog.parentElement !== document.body) throw new NativeDisplayClipboardReadDiscarded();
        };
        const finish = (cancelled: boolean, failure?: unknown) => {
          if (cancelPopup !== cancel) return;
          cancelPopup = undefined;
          dialog.removeEventListener("close", dismissed);
          close.removeEventListener("click", dismiss);
          cancelButton?.removeEventListener("click", decline);
          input?.removeEventListener("keydown", keydown);
          unmountPicker?.();
          for (const { button, click } of choices) button.removeEventListener("click", click);
          dialog.removeEventListener("cancel", escape);
          try { if (dialog.open) dialog.close(); } finally { dialog.remove(); }
          if (failure) reject(failure);
          else if (cancelled) reject(readingClipboard ? new NativeDisplayClipboardReadDiscarded() : new Error("The native display popup owner or transcript changed."));
          else resolve(readingClipboard ? clipboardValue : sending ? choice : popup.action === "showTagImport" ? tagDecision : popup.action === "showInput" || popup.icons ? inputValue : popup.action === "showButtons" ? buttonSelection : popup.action === "showDialog" ? choice : undefined);
        };
        const importTags = (action: NativeTagImportDecision["action"]) => {
          const selected: number[] = [];
          for (const [index, checkbox] of tagCheckboxes.entries()) if (checkbox.checked && action !== "none" && (action !== "existing" || popup.tagImport!.candidates[index].kind !== "new")) selected.push(index);
          tagDecision = { action, selected, remember: remember!.checked }; dialog.close();
        };
        const dismissed = () => finish(readingClipboard && clipboardPending), dismiss = () => {
          if (readingClipboard) {
            if (clipboardPending || cancelPopup !== cancel) return;
            const failed = (cause: unknown) => {
              if (cancelPopup !== cancel) return;
              try { assertClipboardOwner(); } catch (ownerError) { finish(false, ownerError); return; }
              finish(false, new Error("The clipboard could not be read.", { cause }));
            };
            let read: Promise<string>;
            try {
              assertClipboardOwner();
              const clipboard = document.defaultView?.navigator.clipboard;
              if (typeof clipboard?.readText !== "function") throw new Error("This client does not support clipboard reading.");
              clipboardPending = true; close.disabled = true;
              // Invoke inside this click handler, before any await, to retain user activation.
              read = clipboard.readText();
            } catch (cause) { failed(cause); return; }
            void Promise.resolve(read).then(value => {
              if (cancelPopup !== cancel) return;
              try {
                assertClipboardOwner();
                clipboardValue = text(value, 65_536, true);
                finish(false);
              } catch (cause) { failed(cause); }
            }, failed);
            return;
          }
          if (popup.tagImport) { importTags("selected"); return; }
          if (sending) {
            try { assertSend(); confirmedSend = { value: popup.text!, generationType: popup.generationType!, assertActive: assertSend, assertOwner: assertSendOwner }; }
            catch (cause) { finish(false, cause); return; }
          }
          if (popup.icons) inputValue = "";
          choice = 1; if (input) inputValue = input.value; if (popup.buttons?.multiple) buttonSelection = [...buttonIndexes]; dialog.close();
        }, decline = () => {
          choice = 0; tagDecision = null;
          if (readingClipboard) finish(clipboardPending); else dialog.close();
        }, escape = (event: Event) => {
          event.preventDefault(); choice = null; buttonSelection = null; inputValue = null; tagDecision = null;
          if (readingClipboard) finish(clipboardPending); else dialog.close();
        }, cancel = () => finish(true);
        const keydown = (event: KeyboardEvent) => {
          if (event.key !== "Enter" || event.isComposing || event.altKey || event.shiftKey || !popup.input?.submitOnEnter || (popup.input.rows > 1 && !event.ctrlKey)) return;
          event.preventDefault(); dismiss();
        };
        if (popup.tagImport) {
          const controls = dialog.querySelector(".native-display-popup-actions")!;
          for (const [action, title] of [["all", "Import All"], ["existing", "Import Existing"], ["none", "Import None"]] as const) {
            const button = document.createElement("button"), click = () => importTags(action);
            button.type = "button"; button.textContent = title; button.addEventListener("click", click);
            choices.push({ button, click }); controls.insertBefore(button, close);
          }
        }
        cancelPopup = cancel;
        dialog.addEventListener("close", dismissed);
        close.addEventListener("click", dismiss);
        cancelButton?.addEventListener("click", decline);
        input?.addEventListener("keydown", keydown);
        dialog.addEventListener("cancel", escape);
        try { document.body.append(dialog); dialog.showModal(); if (sending || readingClipboard) cancelButton!.focus(); }
        catch (cause) { cancel(); reject(cause); }
      });
    },
    showCharacter(handle, command) {
      const definition = parseTavernHelperDisplayCommand(command);
      const before = view, owner = selected, container = getContainer(), document = container?.ownerDocument;
      const assertOwner = () => {
        if (!before || view !== before || !owner || selected !== owner || !surfaceId || surfaceId !== handle.surfaceId || handle.epoch !== before.epoch || definition.epoch !== before.epoch || definition.revision !== before.revision || !container?.isConnected || getContainer() !== container || viewContainer !== container || viewDocument !== document || !document?.defaultView || !document.body) throw new Error("The native character definition targets a stale surface.");
        for (const entry of entries.values()) { ensureElement(entry.element); if (entry.element.ownerDocument !== document) invalid(); }
      };
      if (definition.action !== "showCharacter") invalid();
      assertOwner();
      const character = definition.character!, card = characterCard(character.card);
      const data = card.data && typeof card.data === "object" && !Array.isArray(card.data) ? card.data as Record<string, unknown> : undefined;
      const region = document!.createElement("section"), heading = document!.createElement("h2"), close = document!.createElement("button"), content = document!.createElement("div"), note = document!.createElement("p");
      region.className = "native-display-character-definition";
      region.setAttribute("role", "region");
      region.dataset.characterId = definition.characterId!;
      region.dataset.characterAvatar = character.avatar;
      heading.id = `native-character-${createUuid()}`;
      heading.textContent = `Character definition: ${character.name}`;
      region.setAttribute("aria-labelledby", heading.id);
      close.type = "button"; close.textContent = "Close character definition"; close.className = "secondary-btn";
      const header = document!.createElement("div"); header.className = "native-display-character-header"; header.append(heading, close);
      note.textContent = "Read-only card definition. Chat selection is unchanged.";
      content.className = "native-display-character-content"; content.append(note);
      const field = (key: string, label: string, value: unknown, parent: HTMLElement = content) => {
        const wrapper = document!.createElement("label"), title = document!.createElement("span"), input = document!.createElement("textarea");
        wrapper.className = "native-display-character-field"; title.textContent = label;
        input.name = key; input.readOnly = true;
        input.value = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value, null, 2);
        input.rows = 4;
        wrapper.append(title, input); parent.append(wrapper);
      };
      for (const [key, label] of [
        ["name", "Name"], ["description", "Description"], ["personality", "Personality"], ["scenario", "Scenario"],
        ["first_mes", "First message"], ["mes_example", "Message examples"], ["system_prompt", "System prompt"],
        ["post_history_instructions", "Post-history instructions"], ["creator", "Creator"],
        ["character_version", "Character version"], ["creator_notes", "Creator notes"],
      ]) field(key, label, card[key] ?? data?.[key]);
      const greetings = card.alternate_greetings ?? data?.alternate_greetings;
      if (Array.isArray(greetings)) greetings.forEach((greeting, index) => field(`alternate_greetings[${index}]`, `Alternate greeting ${index + 1}`, greeting));
      const raw = document!.createElement("details"), summary = document!.createElement("summary");
      summary.textContent = "Full card (raw, including opaque fields)"; raw.append(summary);
      field("raw_card", "Raw full card", character.card, raw); content.append(raw); region.append(header, content);
      dismissCharacter?.();
      const previousFocus = document!.activeElement;
      const dismiss = () => {
        const restoreFocus = region.contains(document!.activeElement);
        close.removeEventListener("click", dismiss); region.remove();
        if (dismissCharacter === dismiss) dismissCharacter = undefined;
        if (restoreFocus && previousFocus?.isConnected && "focus" in previousFocus) (previousFocus as HTMLElement).focus({ preventScroll: true });
      };
      dismissCharacter = dismiss; close.addEventListener("click", dismiss);
      try {
        assertOwner(); document!.body.append(region); close.focus({ preventScroll: true }); assertOwner();
        if (dismissCharacter !== dismiss || !region.isConnected || region.parentElement !== document!.body || region.ownerDocument !== document) throw new Error("The native character definition could not be mounted.");
      } catch (cause) { dismiss(); throw cause; }
    },
    takeEchoDismissal() { return echoDismissals.shift(); },
    takeLoaderStop() {
      const id = loaderStops.values().next().value;
      if (id) loaderStops.delete(id);
      return id;
    },
    retireCommand(commandId) {
      const id = uuid(commandId); retireToasts.get(id)?.();
      emptyGroupRows.get(id)?.remove(); emptyGroupRows.delete(id);
      retireMessage(id);
      for (const [owner, lock] of controlLocks) if (lock.commandId === id) { lock.abort.abort(); controlLocks.delete(owner); }
    },
    showToast(handle, command) {
      if (!view || handle.epoch !== view.epoch || !surfaceId || handle.surfaceId !== surfaceId) throw new Error("The native display toast targets a stale surface.");
      const toast = parseTavernHelperDisplayCommand(command);
      if (toast.action !== "showToast" || toast.epoch !== view.epoch || toast.revision !== view.revision) invalid();
      const container = getContainer();
      if (!container?.isConnected) invalid();
      if (toast.loader) return mountLoader(container, toast);
      const echo = toast.echo;
      if (echo?.preventDuplicates && lastEcho && lastEcho.text === toast.text) {
        // The visible toast keeps its own action. Never attach a second callback to the same click.
        if (echo.awaitDismissal) return lastEcho.closed.then(() => false);
        if (echo.clickable) echoDismissals.push({ commandId: toast.id, clicked: false });
        return;
      }
      if (dismissToasts.size >= 3) throw new Error("Dismiss an existing script notification before displaying another.");
      const document = container.ownerDocument;
      const notification = document.createElement("div"), close = document.createElement("button");
      const action = echo?.clickable ? document.createElement("button") : undefined;
      const content = action ?? document.createElement("div");
      notification.className = "native-display-toast";
      const severity = toast.severity ?? "info";
      notification.dataset.severity = severity;
      // Only reviewed toast rules consume these tokens. Never apply script classes to host UI.
      if (echo?.cssClass) notification.dataset.echoClass = echo.cssClass;
      if (echo?.color) notification.style.backgroundColor = echo.color;
      notification.setAttribute("role", severity === "error" || severity === "warning" ? "alert" : "status");
      notification.setAttribute("aria-live", severity === "error" || severity === "warning" ? "assertive" : "polite");
      notification.setAttribute("aria-atomic", "true");
      if (toast.title !== undefined || toast.severity !== undefined) {
        const heading = document.createElement("strong");
        if (echo?.html && toast.title) {
          heading.textContent = severity + ": ";
          appendNativeHtml(heading, toast.title);
        } else heading.textContent = `${severity}: ${toast.title ?? ""}`.trimEnd();
        notification.append(heading);
      }
      content.className = "native-display-toast-content";
      appendNativeOutput(content, toast);
      close.type = "button";
      close.textContent = "Dismiss";
      close.setAttribute("aria-label", "Dismiss script notification");
      notification.append(content, close);
      const details = toast.details ? document.createElement("button") : undefined;
      const mountedView = view, initialFocus = document.activeElement;
      let closeDetails: (() => void) | undefined;
      let visible = true, retired = false;
      let timer: ReturnType<typeof setTimeout> | undefined, retentionTimer: ReturnType<typeof setTimeout> | undefined;
      const release = () => { if (!visible && !closeDetails) { clearTimeout(retentionTimer); retentionTimer = undefined; retireToasts.delete(toast.id); } };
      let onDismiss: (() => void) | undefined;
      let clicked = false;
      const activate = () => {
        if (retired || !visible || !notification.isConnected || view !== mountedView || surfaceId !== handle.surfaceId || getContainer() !== container || !container.isConnected) return;
        clicked = true;
        dismiss();
      };
      const pause = () => { clearTimeout(timer); timer = undefined; };
      const extend = () => {
        pause();
        if (visible && echo?.extendedTimeout) timer = setTimeout(dismiss, echo.extendedTimeout);
      };
      const dismiss = () => {
        if (!visible) return;
        notification.removeEventListener("mouseenter", pause);
        notification.removeEventListener("mouseleave", extend);
        clearTimeout(timer); timer = undefined;
        close.removeEventListener("click", dismiss);
        action?.removeEventListener("click", activate);
        details?.removeEventListener("click", showDetails);
        notification.remove(); dismissToasts.delete(dismiss); visible = false;
        if (!dismissToasts.size) { toastStack?.remove(); toastStack = undefined; }
        release();
        onDismiss?.();
      };
      const retire = () => { retired = true; dismiss(); closeDetails?.(); };
      const showDetails = () => {
        if (retired || !visible || closeDetails) return;
        if (view !== mountedView || surfaceId !== handle.surfaceId || getContainer() !== container || !container.isConnected || !notification.isConnected) { retire(); return; }
        dismissToastDetails?.();
        const dialog = document.createElement("dialog"), heading = document.createElement("h2"), content = document.createElement("pre"), close = document.createElement("button");
        if (typeof dialog.showModal !== "function") throw new Error("This client does not support native dialogs.");
        dialog.className = "native-display-popup native-display-toast-details-dialog";
        heading.id = `native-toast-details-${createUuid()}`; heading.textContent = toast.details!.title;
        content.className = "native-display-popup-content native-display-popup-text"; content.textContent = toast.details!.text;
        dialog.setAttribute("aria-labelledby", heading.id); dialog.setAttribute("aria-modal", "true");
        close.type = "button"; close.textContent = "Close"; close.autofocus = true;
        dialog.append(heading, content, close);
        const previousFocus = document.activeElement;
        const finish = () => {
          if (closeDetails !== finish) return;
          closeDetails = undefined;
          if (dismissToastDetails === finish) dismissToastDetails = undefined;
          close.removeEventListener("click", finish); dialog.removeEventListener("close", finish); dialog.removeEventListener("cancel", escape);
          try { if (dialog.open) dialog.close(); } finally { dialog.remove(); }
          const target = previousFocus?.isConnected ? previousFocus : initialFocus;
          if (target?.isConnected && "focus" in target) (target as HTMLElement).focus({ preventScroll: true });
          release();
        };
        const escape = (event: Event) => { event.preventDefault(); finish(); };
        closeDetails = finish;
        dismissToastDetails = finish;
        close.addEventListener("click", finish); dialog.addEventListener("close", finish); dialog.addEventListener("cancel", escape);
        try { document.body.append(dialog); dialog.showModal(); close.focus({ preventScroll: true }); }
        catch (cause) { finish(); throw cause; }
      };
      if (details) {
        details.type = "button"; details.textContent = "Show details"; details.className = "native-display-toast-details";
        details.addEventListener("click", showDetails); notification.insertBefore(details, close);
        if (!toast.persistent) retentionTimer = setTimeout(retire, 5 * 60_000);
      }
      if (action) {
        action.type = "button";
        action.title = "Run script action";
        action.addEventListener("click", activate);
      }
      if (toast.persistent || details || action) retireToasts.set(toast.id, retire);
      close.addEventListener("click", dismiss);
      dismissToasts.add(dismiss);
      try {
        if (!toastStack) { toastStack = document.createElement("div"); toastStack.className = "native-display-toasts"; document.body.append(toastStack); }
        toastStack.append(notification);
        if (echo) {
          const current = { text: toast.text!, closed: new Promise<boolean>(resolve => {
            onDismiss = () => {
              if (lastEcho === current) lastEcho = undefined;
              if (!retired && action && !echo.awaitDismissal) echoDismissals.push({ commandId: toast.id, clicked });
              resolve(clicked);
            };
          }) };
          lastEcho = current;
          if (echo.timeout) timer = setTimeout(dismiss, echo.timeout);
          notification.addEventListener("mouseenter", pause);
          notification.addEventListener("mouseleave", extend);
          if (echo.awaitDismissal) return current.closed;
        } else if (!toast.persistent) timer = setTimeout(dismiss, 5_000);
      } catch (cause) { retire(); throw cause; }
    },
    async copyText(handle, value) {
      text(value, 65_536, true);
      if (!view || handle.epoch !== view.epoch) throw new Error("The native display surface is stale. Refresh the transcript before continuing.");
      if (!surfaceId || handle.surfaceId !== surfaceId) throw new Error("The native display surface is no longer available.");
      const container = getContainer();
      if (!container || !container.isConnected) invalid();
      const document = container.ownerDocument;
      try {
        const clipboard = document.defaultView?.navigator.clipboard;
        if (typeof clipboard?.writeText === "function") await clipboard.writeText(value);
        else {
          const dialogs = document.querySelectorAll("dialog[open]");
          const parent = dialogs.item(dialogs.length - 1) ?? document.body;
          const input = document.createElement("textarea");
          input.value = value;
          try {
            parent.appendChild(input);
            input.focus();
            input.select();
            if (!document.execCommand("copy")) throw new Error("Browser denied clipboard copying.");
          } finally { input.remove(); }
        }
      } finally {
        if (view?.epoch !== handle.epoch || surfaceId !== handle.surfaceId || getContainer() !== container || !container.isConnected) throw new NativeDisplayCopyOutcomeUnknown();
      }
    },
  };
}

const NATIVE_POPUP_TAGS = new Set("a b blockquote br code del div em h1 h2 h3 h4 h5 h6 hr i li ol p pre s span strong sub sup table tbody td th thead tr ul".split(" "));

function appendNativeHtml(content: HTMLElement, html: string): void {
  const template = content.ownerDocument.createElement("template");
  template.innerHTML = html;
  // Accept only the server's fixed tag-only policy, never attributes or resources.
  for (const element of template.content.querySelectorAll("*")) {
    if (!NATIVE_POPUP_TAGS.has(element.localName) || element.attributes.length) invalid();
  }
  content.append(template.content);
}
function appendNativeOutput(content: HTMLElement, command: NativeDisplayCommand): void {
  if (command.echo?.html) return appendNativeHtml(content, command.text!);
  if (command.format === "markdown" || command.action === "showDialog" || command.action === "showButtons" || command.action === "showInput") {
    appendNativeHtml(content, command.html!);
  } else {
    content.classList.add("native-display-popup-text");
    content.textContent = command.text!;
  }
}

function createUuid(): string { return globalThis.crypto.randomUUID(); }

type NativeDisplayControllerOptions = {
  api: NativeDisplayApiClient;
  selection: NativeDisplaySelection;
  registry: NativeDisplayRegistry;
  onRefresh: (signal: AbortSignal, print?: NativeDisplayCommand["print"]) => Promise<void>;
  onReveal: (messageId: number, signal: AbortSignal, history?: "keep" | "top") => Promise<void>;
  onNavigate?: (action: "togglePanels" | "showChatManager" | "renderPromptManager" | "previewPromptManager", signal: AbortSignal, assertCurrent: () => void) => Promise<void>;
  onReloadEditor?: (editor: NonNullable<NativeDisplayCommand["editor"]>, signal: AbortSignal, assertCurrent: () => void) => Promise<boolean>;
  onState?: (state: NativeDisplayState) => void;
  now?: () => number;
};
export type TavernHelperDisplayController = {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  dispose(): void;
  getState(): NativeDisplayState;
  getStatus(): NativeDisplayStatus;
};

export function createTavernHelperDisplayController(options: NativeDisplayControllerOptions): TavernHelperDisplayController {
  const selected = selection(options.selection), now = options.now ?? Date.now;
  const { api, registry } = options;
  let state: NativeDisplayState = { status: "disconnected", error: "" };
  let started = false, stopped = false, surfaceId = "", expiresAt = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined, leaseTimer: ReturnType<typeof setTimeout> | undefined;
  let closePromise: Promise<void> | undefined;
  const abort = new AbortController();
  const seen = new Set<string>();
  const publish = (status: NativeDisplayState["status"], error = "") => { state = { status, error }; options.onState?.({ ...state }); };
  const currentView = () => {
    const view = registry.getView();
    if (!view) throw new Error("The native display surface is not currently bound to a transcript view.");
    return view;
  };
  const request = (path: string, body: unknown, timeoutMs = 8_000) => api<unknown>(path ? `${ROOT}${path}` : ROOT, { method: "POST", body: JSON.stringify(body), signal: abort.signal, timeoutMs });
  const renew = (expiry: number) => {
    expiresAt = expiry; clearTimeout(leaseTimer);
    leaseTimer = setTimeout(() => { void disconnect("The native display lease expired. Explicitly reconnect."); }, Math.max(0, expiry - now()));
  };
  const closeSurface = (id: string) => api<unknown>(ROOT, { method: "DELETE", body: JSON.stringify({ surfaceId: id }), timeoutMs: 2_000 }).then(value => { parseTavernHelperDisplayClosed(value); }).catch(() => undefined);
  const close = () => surfaceId ? closeSurface(surfaceId) : Promise.resolve();
  const assertSelection = () => {
    const current = registry.getSelection();
    if (!current || !sameSelection(current, selected)) throw new Error("The selected conversation changed. Disconnect and reconnect the native display.");
  };
  const disconnect = (error = ""): Promise<void> => {
    if (stopped) return closePromise ?? Promise.resolve();
    stopped = true; clearTimeout(pollTimer); clearTimeout(leaseTimer); abort.abort(); registry.unbindSurface(surfaceId);
    publish("disconnected", error);
    closePromise = close();
    return closePromise;
  };
  const assertActive = () => { if (stopped || state.status !== "connected" || !surfaceId || !registry.isBoundSurface(surfaceId)) throw new Error("The native display surface is disconnected."); assertSelection(); };
  const assertCommandView = (command: NativeDisplayCommand, view: NativeDisplayView) => {
    if (command.epoch !== view.epoch || command.revision !== view.revision) throw new Error("The native display command targets a stale transcript view.");
  };
  const execute = async (command: NativeDisplayCommand) => {
    assertActive();
    const before = currentView(); assertCommandView(command, before);
    let result: NativeDisplayCommandResult;
    let revealedView: NativeDisplayView | undefined;
    if (command.action === "query") result = { nodes: registry.query(command.messageId) };
    else if (command.action === "addOneMessage") {
      result = { matched: registry.addOneMessage({ surfaceId, epoch: before.epoch }, command) };
    }
    else if (command.action === "reloadWorldInfoEditor") {
      if (!options.onReloadEditor) throw Error("The World Info editor is unavailable.");
      const check = () => { assertActive(); assertCommandView(command, currentView()); };
      result = { matched: await waitForAbort(options.onReloadEditor(command.editor!, abort.signal, check), abort.signal) };
      check();
    }
    else if (command.action === "setReasoningVisibility") {
      result = { matched: registry.setReasoningVisibility({ surfaceId, epoch: before.epoch }, command.reasoning!) };
    }
    else if (command.action === "revealMessage") {
      revealedView = await waitForAbort(registry.revealMessage({ surfaceId, epoch: before.epoch }, command.messageId!, abort.signal, async (messageId, signal) => {
        assertActive(); assertCommandView(command, currentView());
        if (command.history) await options.onReveal(messageId, signal, command.history);
        else await options.onReveal(messageId, signal);
        assertActive();
      }, command.history, command.scroll), abort.signal);
      result = { revealed: true };
    }
    else if (command.action === "readText") {
      const nodeHandle = { surfaceId, epoch: before.epoch, nodeId: command.nodeId! };
      result = { text: registry.read(nodeHandle) };
    } else if (command.action === "writeText") {
      const nodeHandle = { surfaceId, epoch: before.epoch, nodeId: command.nodeId! };
      registry.write(nodeHandle, command.text!); result = { written: true };
    } else if (command.action === "readInput") {
      result = { text: registry.readInput({ surfaceId, epoch: before.epoch }) };
    } else if (command.action === "takeSourceInput") {
      result = registry.takeSourceInput({ surfaceId, epoch: before.epoch });
    } else if (command.action === "togglePanels" || command.action === "showChatManager" || command.action === "renderPromptManager" || command.action === "previewPromptManager") {
      if (!options.onNavigate) throw new Error("The connected display cannot navigate this conversation.");
      const assertCurrent = () => { assertActive(); assertCommandView(command, currentView()); };
      await waitForAbort(options.onNavigate(command.action, abort.signal, assertCurrent), abort.signal);
      result = { applied: true };
    } else if (command.action === "showEmptyGroup") {
      registry.showEmptyGroup({ surfaceId, epoch: before.epoch }, command); result = { shown: true };
    } else if (command.action === "writeInput") {
      registry.writeInput({ surfaceId, epoch: before.epoch }, command.text!, command.focus); result = { written: true };
    } else if (command.action === "setSendButtonsEnabled" || command.action === "setSwipeButtonsEnabled") {
      registry.setButtonsEnabled({ surfaceId, epoch: before.epoch }, command); result = { written: true };
    } else if (command.action === "copyText") {
      await waitForAbort(registry.copyText({ surfaceId, epoch: before.epoch }, command.text!), abort.signal);
      result = { copied: true };
    } else if (command.action === "showToast" && !command.echo?.awaitDismissal) {
      registry.showToast({ surfaceId, epoch: before.epoch }, command); result = { shown: true };
    } else if (command.action === "showCharacter") {
      registry.showCharacter({ surfaceId, epoch: before.epoch }, command); result = { shown: true };
    } else if (command.action === "showToast" || command.action === "showPopup" || command.action === "showDialog" || command.action === "showButtons" || command.action === "showIconPicker" || command.action === "showInput" || command.action === "showTagImport" || command.action === "sendInput" || command.action === "readClipboard") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const heartbeat = async () => {
        try {
          assertActive(); assertCommandView(command, currentView());
          const response = parseTavernHelperDisplayPoll(await request("/poll", { surfaceId, view: currentView(), dialogCommandId: command.id, echoDismissal: registry.takeEchoDismissal() }), surfaceId, now());
          if (finished || stopped) return;
          for (const id of response.retiredCommandIds ?? []) registry.retireCommand(id);
          if (response.commands.length || response.dialogCommandId !== command.id) throw new Error("The native popup command is no longer owned. Inspect before reconnecting.");
          assertActive(); assertCommandView(command, currentView()); renew(response.expiresAt);
          timer = setTimeout(() => { void heartbeat(); }, 500);
        } catch (cause) { if (!finished && !stopped) await disconnect(cause instanceof Error ? cause.message : UNCERTAIN); }
      };
      timer = setTimeout(() => { void heartbeat(); }, 500);
      try {
        const handle = { surfaceId, epoch: before.epoch };
        const assertSend = () => {
          assertActive(); assertCommandView(command, currentView());
          if (registry.readInput(handle) !== command.text) throw new Error("The native display composer changed before sending.");
        };
        if (command.action === "sendInput") assertSend();
        const choice = command.action === "showToast"
          ? await waitForAbort(Promise.resolve(registry.showToast(handle, command)), abort.signal)
          : await waitForAbort(registry.showPopup(handle, command), abort.signal);
        if (command.action === "showToast") result = command.echo?.clickable ? { closed: true, clicked: choice === true } : { closed: true };
        else if (command.action === "sendInput") {
          assertActive(); assertCommandView(command, currentView());
          if (choice === 1) {
            assertSend();
            result = resultFor("sendInput", await waitForAbort(registry.sendInput(handle, command.text!, abort.signal, command.generationType!), abort.signal));
          } else if (choice === 0 || choice === null) result = { sent: false };
          else invalid();
        } else if (command.action === "readClipboard") result = resultFor("readClipboard", choice === null ? { read: false } : { read: true, text: choice });
        else if (command.action === "showButtons") result = resultFor("showButtons", { closed: true, selection: choice });
        else if (command.action === "showInput" || command.action === "showIconPicker") result = resultFor(command.action, { closed: true, value: choice });
        else if (command.action === "showTagImport") result = resultFor("showTagImport", { closed: true, tagImport: choice }, command.tagImport);
        else if (command.action === "showDialog") {
          if (choice !== 0 && choice !== 1 && choice !== null) invalid();
          result = { closed: true, choice };
        } else result = { closed: true };
      } finally { finished = true; clearTimeout(timer); }
    } else {
      await waitForAbort(options.onRefresh(abort.signal, command.print), abort.signal);
      assertActive();
      const after = currentView();
      if (after.epoch === before.epoch) throw new Error("The transcript refresh completed without committing a new display view.");
      result = { refreshed: true };
    }
    let view: NativeDisplayView;
    try {
      assertActive();
      view = currentView();
      if (command.action !== "refresh" && (view.revision !== before.revision || view.headerPresent !== before.headerPresent || (command.action !== "revealMessage" && view.epoch !== before.epoch))) throw new Error("The transcript view changed during the native display operation.");
      if (command.action === "revealMessage" && (view.epoch !== revealedView?.epoch || !registry.query().some(node => node.messageId === command.messageId))) throw new Error("The revealed message view was replaced before acknowledgement.");
    } catch (cause) {
      if (command.action === "sendInput" && "sent" in result && result.sent) throw new NativeDisplaySendOutcomeUnknown();
      if (command.action === "readClipboard") throw new NativeDisplayClipboardReadDiscarded();
      throw cause;
    }
    return { view, result };
  };
  const acknowledge = async (command: NativeDisplayCommand, receipt: { ok: boolean; view: NativeDisplayView; result?: unknown; error?: string }) => {
    const body = { surfaceId, commandId: command.id, ok: receipt.ok, view: receipt.view, ...(receipt.result === undefined ? {} : { result: receipt.result }), ...(receipt.error ? { error: receipt.error.slice(0, 512) } : {}) };
    parseTavernHelperDisplayAcknowledgement(await request("/ack", body));
  };
  const poll = async () => {
    if (stopped) return;
    try {
      assertActive();
      const stopLoaderId = registry.takeLoaderStop();
      const response = parseTavernHelperDisplayPoll(await request("/poll", { surfaceId, view: currentView(), echoDismissal: registry.takeEchoDismissal(), ...(stopLoaderId ? { stopLoaderId } : {}) }), surfaceId, now());
      assertActive(); renew(response.expiresAt);
      for (const id of response.retiredCommandIds ?? []) registry.retireCommand(id);
      for (const command of response.commands) {
        if (seen.has(command.id) || seen.size >= 256) invalid();
        seen.add(command.id);
        let receipt: { ok: boolean; view: NativeDisplayView; result?: unknown; error?: string };
        try { const executed = await execute(command); receipt = { ok: true, view: executed.view, result: executed.result }; }
        catch (cause) {
          if (stopped) return;
          if (cause instanceof NativeDisplayCopyOutcomeUnknown || cause instanceof NativeDisplaySendOutcomeUnknown || cause instanceof NativeDisplayClipboardReadDiscarded) throw cause;
          const view = registry.getView();
          if (!view) throw cause;
          receipt = { ok: false, view, error: command.action === "sendInput" && cause instanceof Error ? cause.message : "Native display operation failed; inspect the current view before reconnecting." };
        }
        if (stopped) return;
        if (command.action === "copyText") {
          try { assertActive(); assertCommandView(command, currentView()); }
          catch { throw new NativeDisplayCopyOutcomeUnknown(); }
        }
        if (command.action === "readClipboard") {
          try { assertActive(); assertCommandView(command, currentView()); }
          catch { throw new NativeDisplayClipboardReadDiscarded(); }
        }
        if (command.action === "sendInput" && receipt.ok && (receipt.result as NativeDisplaySendResult).sent) {
          try { assertActive(); assertCommandView(command, currentView()); }
          catch { throw new NativeDisplaySendOutcomeUnknown(); }
        }
        if (command.action === "revealMessage" && receipt.ok) {
          assertActive();
          const view = currentView();
          if (view.epoch !== receipt.view.epoch || view.revision !== receipt.view.revision || view.headerPresent !== receipt.view.headerPresent || !registry.query().some(node => node.messageId === command.messageId)) throw new Error("The revealed message view was replaced before acknowledgement.");
        }
        try { await acknowledge(command, receipt); }
        catch (cause) {
          if (command.action === "sendInput" && receipt.ok && (receipt.result as NativeDisplaySendResult).sent) throw new NativeDisplaySendOutcomeUnknown();
          throw cause;
        }
        if (!receipt.ok) { await disconnect(command.action === "sendInput" ? receipt.error : UNCERTAIN); return; }
      }
      if (!stopped) pollTimer = setTimeout(() => { void poll(); }, 500);
    } catch (cause) { if (!stopped) await disconnect(cause instanceof Error ? cause.message : UNCERTAIN); }
  };
  const connect = async () => {
    if (started || stopped) throw new Error("Create a new native display connection after disconnecting.");
    started = true; publish("connecting");
    try {
      const view = currentView(); assertSelection();
      const registration = parseTavernHelperDisplayRegistration(await request("", { selection: selected, view }), selected, now());
      surfaceId = registration.surfaceId;
      if (stopped) { await close(); return; }
      assertSelection();
      if (currentView().epoch !== view.epoch) throw new Error("The displayed view changed during connection. Reconnect explicitly.");
      registry.bindSurface(surfaceId);
      renew(registration.expiresAt); publish("connected");
      pollTimer = setTimeout(() => { void poll(); }, 0);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : UNCERTAIN;
      if (!stopped) await disconnect(message);
      throw cause;
    }
  };
  return {
    connect,
    disconnect: () => disconnect(),
    dispose: () => { void disconnect(); },
    getState: () => ({ ...state }),
    getStatus: () => {
      if (state.status !== "connected" || !surfaceId || !registry.isBoundSurface(surfaceId)) return { connected: false };
      const view = registry.getView();
      if (!view) return { connected: false };
      return { connected: true, handle: { surfaceId, epoch: view.epoch }, selection: { ...selected }, expiresAt, view };
    },
  };
}

function parseTavernHelperDisplayClosed(value: unknown): true {
  if (fields(value, ["closed"]).closed !== true) invalid();
  return true;
}
function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("The native display operation was aborted."));
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(new Error("The native display operation was aborted.")); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", abort); resolve(value); }, cause => { signal.removeEventListener("abort", abort); reject(cause); });
  });
}
