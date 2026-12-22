import type { ApiRequestInit } from "./api";

export type PersonaContextSelection = { kind: "character" | "group"; id: string; chatId: string };
export type PersonaContextReason = "chat" | "connection" | "default" | "current" | "choice" | "none";
export type PersonaContextChoice = { id: string; name: string };
export type PersonaContext = {
  selection: PersonaContextSelection;
  revision: string;
  personaRevision: string;
  chatRevision: string;
  selectedId: string;
  proposedId: string;
  reason: PersonaContextReason;
  choices: PersonaContextChoice[];
  autoLock: boolean;
  lockedId: string;
  warnings: string[];
  needsApply: boolean;
};

export type PersonaCatalog = {
  revision: string;
  selectedId: string;
  defaultId: string;
  username: string;
  personas: Array<Record<string, unknown> & { id: string; name: string }>;
  [key: string]: unknown;
};
export type PersonaGreetingRefresh = {
  refreshed: boolean;
  chatRevision: string;
  warnings: { macroWarnings: string[]; regexWarnings: string[]; macroStateChanges: { local: boolean; global: boolean } };
};
export type PersonaContextActivation = { context: PersonaContext; catalog: PersonaCatalog; greeting?: PersonaGreetingRefresh };
export type PersonaContextApi = <T>(path: string, init?: ApiRequestInit) => Promise<T>;

type RecordValue = Record<string, unknown>;
const REVISION = /^[a-f0-9]{64}$/;
const SAFE_ID_BYTES = 240;
const utf8 = new TextEncoder();
const CONTEXT_KEYS = ["selection", "revision", "personaRevision", "chatRevision", "selectedId", "proposedId", "reason", "choices", "autoLock", "lockedId", "warnings", "needsApply"];
const SELECTION_KEYS = ["kind", "id", "chatId"];
const CHOICE_KEYS = ["id", "name"];
const ACTIVATION_KEYS = ["context", "catalog", "greeting"];
const GREETING_KEYS = ["refreshed", "chatRevision", "warnings"];
const GREETING_WARNING_KEYS = ["macroWarnings", "regexWarnings", "macroStateChanges"];
const MACRO_STATE_KEYS = ["local", "global"];
const CREDENTIAL_KEY = /(?:token|password|secret|credential|authorization|bearer|api[_-]?key)/i;

function invalid(message = "The Persona context response is invalid. Reload Persona context before applying."): never { throw new Error(message); }
function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as RecordValue;
}
function exact(value: RecordValue, keys: readonly string[]): RecordValue {
  if (Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value;
}
function text(value: unknown, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && value.length === 0)) invalid();
  return value;
}
function safeId(value: unknown, allowEmpty = false): string {
  const result = text(value, SAFE_ID_BYTES, allowEmpty);
  if (result && (result.trim() !== result || result === "." || result === ".." || /[\\/\u0000-\u001f\u007f]/.test(result))) invalid();
  if (result && utf8.encode(result).length > SAFE_ID_BYTES) invalid();
  return result;
}
function revision(value: unknown): string {
  const result = text(value, 64);
  if (!REVISION.test(result)) invalid();
  return result;
}
function boolean(value: unknown): boolean { if (typeof value !== "boolean") invalid(); return value; }
function sameSelection(a: PersonaContextSelection, b: PersonaContextSelection): boolean { return a.kind === b.kind && a.id === b.id && a.chatId === b.chatId; }
function noCredentials(value: unknown, seen = new Set<unknown>()): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) { for (const item of value) noCredentials(item, seen); return; }
  for (const [key, nested] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key)) invalid("The Persona context response contains a credential field.");
    noCredentials(nested, seen);
  }
}

export function parsePersonaContextSelection(value: unknown): PersonaContextSelection {
  const item = exact(object(value), SELECTION_KEYS);
  if (item.kind !== "character" && item.kind !== "group") invalid();
  return { kind: item.kind, id: safeId(item.id), chatId: safeId(item.chatId) };
}

export function parsePersonaContext(value: unknown, expectedSelection?: PersonaContextSelection): PersonaContext {
  noCredentials(value);
  const item = exact(object(value), CONTEXT_KEYS);
  const selection = parsePersonaContextSelection(item.selection);
  if (expectedSelection && !sameSelection(selection, expectedSelection)) invalid("The Persona context selection changed. Reload Persona context before applying.");
  const selectedId = safeId(item.selectedId, true), proposedId = safeId(item.proposedId, true), lockedId = safeId(item.lockedId, true);
  if (!["chat", "connection", "default", "current", "choice", "none"].includes(String(item.reason))) invalid();
  if (!Array.isArray(item.choices) || item.choices.length > 128) invalid();
  const choices = item.choices.map(value => {
    const choice = exact(object(value), CHOICE_KEYS);
    return { id: safeId(choice.id), name: text(choice.name, 1024) };
  });
  if (new Set(choices.map(choice => choice.id)).size !== choices.length) invalid();
  if (!Array.isArray(item.warnings) || item.warnings.length > 128 || item.warnings.some(value => typeof value !== "string" || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value))) invalid();
  const reason = item.reason as PersonaContextReason;
  if (!["chat", "connection", "default", "current", "choice", "none"].includes(String(reason))) invalid();
  if (reason === "choice" && (choices.length < 2 || proposedId !== "" || item.needsApply !== true)) invalid();
  if (reason === "none" && proposedId !== "") invalid();
  return {
    selection,
    revision: revision(item.revision),
    personaRevision: revision(item.personaRevision),
    chatRevision: revision(item.chatRevision),
    selectedId,
    proposedId,
    reason,
    choices,
    autoLock: boolean(item.autoLock),
    lockedId,
    warnings: [...item.warnings as string[]],
    needsApply: boolean(item.needsApply),
  };
}

export function parsePersonaCatalog(value: unknown): PersonaCatalog {
  const item = object(value);
  // Catalog descriptors intentionally remain opaque to this client so private/unknown
  // Persona fields survive activation; the envelope and identity fields are bounded.
  const result = {
    ...item,
    revision: revision(item.revision),
    selectedId: safeId(item.selectedId, true),
    defaultId: safeId(item.defaultId, true),
    username: text(item.username, 65_536),
  } as PersonaCatalog;
  if (!Array.isArray(item.personas) || item.personas.length > 128) invalid();
  const ids = new Set<string>();
  result.personas = item.personas.map(value => {
    const persona = object(value);
    const id = safeId(persona.id), name = text(persona.name, 1024);
    if (ids.has(id)) invalid();
    ids.add(id);
    return { ...persona, id, name };
  });
  return result;
}

function greeting(value: unknown, chatRevision: string): PersonaGreetingRefresh {
  noCredentials(value);
  const item = exact(object(value), GREETING_KEYS);
  const warnings = exact(object(item.warnings), GREETING_WARNING_KEYS);
  const changes = exact(object(warnings.macroStateChanges), MACRO_STATE_KEYS);
  if (!Array.isArray(warnings.macroWarnings) || warnings.macroWarnings.some(value => typeof value !== "string")) invalid();
  if (!Array.isArray(warnings.regexWarnings) || warnings.regexWarnings.some(value => typeof value !== "string")) invalid();
  const resultRevision = revision(item.chatRevision);
  if (resultRevision !== chatRevision) invalid("The Persona greeting changed while applying. Reload Persona context before applying.");
  return {
    refreshed: boolean(item.refreshed), chatRevision: resultRevision,
    warnings: {
      macroWarnings: [...warnings.macroWarnings as string[]], regexWarnings: [...warnings.regexWarnings as string[]],
      macroStateChanges: { local: boolean(changes.local), global: boolean(changes.global) },
    },
  };
}

export function parsePersonaContextActivation(value: unknown, expectedSelection?: PersonaContextSelection): PersonaContextActivation {
  const item = exact(object(value), ACTIVATION_KEYS);
  const context = parsePersonaContext(item.context, expectedSelection);
  const resultCatalog = parsePersonaCatalog(item.catalog);
  if (resultCatalog.revision !== context.personaRevision || resultCatalog.selectedId !== context.selectedId) invalid("The Persona catalog changed while applying. Reload Persona context before applying.");
  const result: PersonaContextActivation = { context, catalog: resultCatalog };
  if (item.greeting !== undefined) result.greeting = greeting(item.greeting, context.chatRevision);
  return result;
}

export const personaContextReasonLabels: Record<PersonaContextReason, string> = {
  chat: "Chat lock",
  connection: "Connected Persona",
  default: "Default Persona",
  current: "Current Persona",
  choice: "Choose connected Persona",
  none: "No Persona",
};
export const personaContextPriority = ["Chat lock", "Connected Persona", "Default Persona", "Current Persona"] as const;

export type PersonaContextController = {
  resolve(selection: PersonaContextSelection, signal?: AbortSignal): Promise<PersonaContext | null>;
  activate(selection: PersonaContextSelection, expectedRevision: string, personaId?: string, signal?: AbortSignal): Promise<PersonaContextActivation | null>;
  invalidate(): void;
  dispose(): void;
};
export function createPersonaContextController(api: PersonaContextApi, callbacks: { onResolved?: (context: PersonaContext) => void; onActivated?: (result: PersonaContextActivation) => void } = {}): PersonaContextController {
  let disposed = false;
  let resolveToken = 0;
  const resolve = async (selection: PersonaContextSelection, signal?: AbortSignal): Promise<PersonaContext | null> => {
    const expected = parsePersonaContextSelection(selection), token = ++resolveToken;
    const value = await api<unknown>("/personas/context/resolve", { method: "POST", signal, body: JSON.stringify({ selection: expected }) });
    if (disposed || token !== resolveToken || signal?.aborted) return null;
    const context = parsePersonaContext(value, expected);
    if (disposed || token !== resolveToken || signal?.aborted) return null;
    callbacks.onResolved?.(context);
    return context;
  };
  const activate = async (selection: PersonaContextSelection, expectedRevision: string, personaId?: string, signal?: AbortSignal): Promise<PersonaContextActivation | null> => {
    if (disposed) return null;
    const expected = parsePersonaContextSelection(selection);
    const body: Record<string, unknown> = { selection: expected, expectedRevision: revision(expectedRevision) };
    if (personaId !== undefined) body.personaId = safeId(personaId, true);
    const value = await api<unknown>("/personas/context/activate", { method: "POST", signal, body: JSON.stringify(body) });
    if (disposed || signal?.aborted) return null;
    const result = parsePersonaContextActivation(value, expected);
    if (disposed || signal?.aborted) return null;
    callbacks.onActivated?.(result);
    return result;
  };
  return {
    resolve,
    activate,
    invalidate: () => { resolveToken++; },
    dispose: () => { disposed = true; resolveToken++; },
  };
}
