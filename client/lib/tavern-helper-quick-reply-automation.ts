import type { ApiRequestInit } from "./api";
import { isRecord, type TavernHelperRuntimeSelection } from "./tavern-helper";

export const QUICK_REPLY_AUTOMATIC_EVENTS = ["user", "ai", "chatChanged", "groupMemberDraft", "newChat", "beforeGeneration", "worldInfo"] as const;
export type QuickReplyAutomaticEvent = typeof QUICK_REPLY_AUTOMATIC_EVENTS[number];
const eventList = (value: unknown): value is QuickReplyAutomaticEvent[] => Array.isArray(value)
  && value.length <= QUICK_REPLY_AUTOMATIC_EVENTS.length && new Set(value).size === value.length
  && value.every(item => QUICK_REPLY_AUTOMATIC_EVENTS.includes(item));

export type QuickReplyStartupOccurrence = {
  scope: "global" | "chat" | "character";
  linkIndex: number;
  replyIndex: number;
  setName: string;
  label: string;
  message: string;
  disableSend: boolean;
  preventAutoExecute: boolean;
  automationId?: string;
};
export type QuickReplyStartupPlan = { enabled: boolean; revision: string; replies: QuickReplyStartupOccurrence[]; events: Record<QuickReplyAutomaticEvent, QuickReplyStartupOccurrence[]> };
export type QuickReplyStartupController = {
  activationId: string;
  status: "running" | "listening" | "done" | "cancelled" | "error";
  startedAt: number;
  finishedAt?: number;
  completed: number;
  total: number;
  diagnostics: string[];
  events?: QuickReplyAutomaticEvent[];
};
export type QuickReplyStartupStatus = {
  available: boolean;
  executionId?: string;
  selection: TavernHelperRuntimeSelection;
  plan?: QuickReplyStartupPlan;
  controller: QuickReplyStartupController | null;
};
export type QuickReplyStartupTarget = { kind: "character" | "group"; id: string; chatId: string };
type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
export const QUICK_REPLY_STARTUP_PATH = "/tavern-helper/runtime/quick-reply-automation";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const invalid = (): never => { throw Error("Invalid QuickReply startup response. Inspect runtime status before attempting another execution."); };

export function assertQuickReplyStartupStatus(value: unknown): QuickReplyStartupStatus {
  if (!isRecord(value) || typeof value.available !== "boolean" || !isRecord(value.selection)
      || !(value.controller === null || isRecord(value.controller))) return invalid();
  const selection = value.selection;
  if (Object.entries(selection).some(([key, item]) => !["characterId", "groupId", "chatId", "presetName"].includes(key) || typeof item !== "string" || !item)
      || Boolean(selection.characterId && selection.groupId)
      || Boolean(selection.chatId && !selection.characterId && !selection.groupId)
      || Boolean(selection.groupId && !selection.chatId)) return invalid();
  if ((value.available || value.executionId !== undefined) && (typeof value.executionId !== "string" || !UUID.test(value.executionId))) return invalid();
  if (value.plan !== undefined) {
    const plan = value.plan;
    if (!value.available || !isRecord(plan) || typeof plan.enabled !== "boolean" || typeof plan.revision !== "string" || !HASH.test(plan.revision)
        || !Array.isArray(plan.replies) || plan.replies.length > 4096 || !isRecord(plan.events)
        || Object.keys(plan.events).length !== QUICK_REPLY_AUTOMATIC_EVENTS.length) return invalid();
    const buckets = [plan.replies];
    for (const event of QUICK_REPLY_AUTOMATIC_EVENTS) {
      const replies = plan.events[event];
      if (!Array.isArray(replies)) return invalid();
      buckets.push(replies);
    }
    let characters = 0, occurrences = 0;
    for (const replies of buckets) for (const reply of replies) {
      if (++occurrences > 4096) return invalid();
      if (!isRecord(reply) || !["global", "chat", "character"].includes(String(reply.scope))
          || !integer(reply.linkIndex) || !integer(reply.replyIndex)
          || typeof reply.setName !== "string" || typeof reply.label !== "string" || typeof reply.message !== "string"
          || reply.message.length > 65_536 || typeof reply.disableSend !== "boolean" || typeof reply.preventAutoExecute !== "boolean"
          || (reply.automationId !== undefined && typeof reply.automationId !== "string")) return invalid();
      characters += reply.message.length + reply.setName.length + reply.label.length + (reply.automationId?.length ?? 0);
      if (characters > 8 * 1024 * 1024) return invalid();
    }
  }
  if (value.controller !== null) {
    const controller = value.controller;
    if (!value.executionId || typeof controller.activationId !== "string" || !UUID.test(controller.activationId)
        || !["running", "listening", "done", "cancelled", "error"].includes(String(controller.status))
        || !timestamp(controller.startedAt) || (controller.finishedAt !== undefined && !timestamp(controller.finishedAt))
        || !integer(controller.completed) || !integer(controller.total) || controller.completed > controller.total
        || (controller.events !== undefined && !eventList(controller.events))
        || (controller.status === "listening" && (!Array.isArray(controller.events) || controller.events.length === 0 || controller.finishedAt !== undefined))
        || !Array.isArray(controller.diagnostics) || controller.diagnostics.length > 128
        || controller.diagnostics.some(item => typeof item !== "string" || item.length > 4096)) return invalid();
  }
  return value as QuickReplyStartupStatus;
}

export async function loadQuickReplyStartup(api: Api, executionId?: string, includePlan = true, target?: QuickReplyStartupTarget): Promise<QuickReplyStartupStatus> {
  const status = assertQuickReplyStartupStatus(await api<unknown>(QUICK_REPLY_STARTUP_PATH + (includePlan ? "" : "?includePlan=false")));
  if (!status.available || (executionId !== undefined && status.executionId !== executionId) || (includePlan && !status.plan)) {
    throw Error("The native runtime changed or stopped. Refresh runtime status; no startup replies were requested.");
  }
  if (target && (status.selection.chatId !== target.chatId || (target.kind === "character" ? status.selection.characterId : status.selection.groupId) !== target.id)) {
    throw Error("The native runtime targets a different conversation. Select this conversation in Tavern Helper and reload the native runtime before approval.");
  }
  return status;
}

export function quickReplyStartupArmInput(status: QuickReplyStartupStatus, activationId: string, confirmed: boolean, events: QuickReplyAutomaticEvent[] = []) {
  if (!confirmed || !status.available || !status.executionId || !UUID.test(status.executionId) || !UUID.test(activationId)
      || !status.plan?.enabled || !HASH.test(status.plan.revision) || !eventList(events)) {
    throw Error("Review and explicitly approve an enabled QuickReply startup plan before execution.");
  }
  return {
    executionId: status.executionId,
    activationId,
    previousActivationId: status.controller?.activationId ?? null,
    expectedRevision: status.plan.revision,
    confirmExecution: true as const,
    ...(events.length ? { events } : {}),
  };
}

export async function armQuickReplyStartup(api: Api, input: ReturnType<typeof quickReplyStartupArmInput>): Promise<QuickReplyStartupStatus> {
  // This POST may already have executed if its response is lost. Never retry it automatically.
  const status = assertQuickReplyStartupStatus(await api<unknown>(QUICK_REPLY_STARTUP_PATH + "/arm", { method: "POST", body: JSON.stringify(input) }));
  if (status.executionId !== input.executionId || status.controller?.activationId !== input.activationId
      || JSON.stringify(status.controller.events ?? []) !== JSON.stringify(input.events ?? [])) {
    throw Error("Startup admission was not confirmed. Inspect current automation status; do not assume it did not execute.");
  }
  return status;
}

export async function stopQuickReplyStartup(api: Api, executionId: string, activationId: string): Promise<QuickReplyStartupStatus> {
  const status = assertQuickReplyStartupStatus(await api<unknown>(QUICK_REPLY_STARTUP_PATH + "/stop", { method: "POST", body: JSON.stringify({ executionId, activationId }) }));
  if (status.executionId !== executionId || status.controller?.activationId !== activationId || status.controller.status === "running" || status.controller.status === "listening") {
    throw Error("Automation stop was not confirmed. Inspect current automation and generation status.");
  }
  return status;
}
