import type { ApiRequestInit, ChatMessage } from "./api";
import { assertTavernHelperRuntimeStatus, isRecord, type TavernHelperRuntimeStatus } from "./tavern-helper";

export type NativeRenderedSelection = { kind: "character" | "group"; id: string; chatId: string };
type GenerationType = "normal" | "regenerate" | "continue";
type Page = { messages: ChatMessage[]; total: number; headerPresent?: boolean };
type Capture = { type: GenerationType; hasUserInput: boolean; executionId: string; before: Page };
type Admission = Capture & { requestId: string };
type Candidate = { index: number; messageId: number; event: "user_message_rendered" | "character_message_rendered" };
type Ticket = { page: Page; admission: Admission; candidates: Candidate[]; version: number };
type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
type Outcome = { requestId?: unknown; characterId?: unknown; chatId?: unknown; targetKind?: unknown; type?: unknown; status?: unknown; committed?: unknown; drained?: unknown; restored?: unknown; snapshot?: unknown; groupProgress?: unknown };
export interface NativeRenderedEvents {
  capture(type: string, input: string, readBefore: (signal: AbortSignal) => Promise<Page>): Promise<Capture | null>;
  admitted(capture: Capture | null, receipt: { requestId?: unknown; idempotent?: unknown }): void;
  completed(outcome: Outcome, page: Page): void;
  committed(page: Page | null, container: HTMLElement | null, visible: boolean): void;
  cancel(): void;
  invalidatePublication(): void;
  dispose(): void;
}
const ROOT = "/tavern-helper/runtime";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const projectionKeys: Record<string, true> = { index: true, native_display: true, native_display_reasoning: true, native_display_html: true, native_display_reasoning_html: true, native_regex_warnings: true };

function matchesRuntime(status: TavernHelperRuntimeStatus, selection: NativeRenderedSelection, executionId?: string): status is TavernHelperRuntimeStatus & { executionId: string } {
  return status.available && status.active && status.mode === "native" && typeof status.executionId === "string" && UUID.test(status.executionId) &&
    (executionId === undefined || executionId === status.executionId) && status.selection.chatId === selection.chatId &&
    (selection.kind === "character" ? status.selection.characterId === selection.id && status.selection.groupId === undefined : status.selection.groupId === selection.id && status.selection.characterId === undefined);
}
function rawMessage(row: ChatMessage): string {
  return JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !Object.hasOwn(projectionKeys, key))));
}
function candidatesFor(admission: Admission, outcome: Outcome, page: Page, group: boolean): Candidate[] {
  if (typeof page.headerPresent !== "boolean" || typeof admission.before.headerPresent !== "boolean") return [];
  const beforeOffset = admission.before.headerPresent ? 1 : 0, offset = page.headerPresent ? 1 : 0;
  const previousTotal = admission.before.total - beforeOffset;
  const previous = new Map(admission.before.messages.map(row => [row.index - beforeOffset, row]));
  const evidence = new Map<number, { member?: string; message?: Record<string, unknown> }>();
  const snapshot = isRecord(outcome.snapshot) ? outcome.snapshot : null;
  const progress = isRecord(outcome.groupProgress) ? outcome.groupProgress : null;
  if (group) {
    if (!progress || !Array.isArray(progress.completed)) return [];
    for (const entry of progress.completed) {
      if (!isRecord(entry) || !Number.isSafeInteger(entry.messageIndex) || typeof entry.member !== "string") return [];
      evidence.set(Number(entry.messageIndex), { member: entry.member });
    }
  } else {
    if (!snapshot || !Number.isSafeInteger(snapshot.messageIndex) || !isRecord(snapshot.message) || typeof snapshot.message.mes !== "string") return [];
    evidence.set(Number(snapshot.messageIndex), { message: snapshot.message });
  }
  let firstReply = page.total;
  for (const index of evidence.keys()) firstReply = Math.min(firstReply, index);
  const users: Candidate[] = [], replies: Candidate[] = [];
  for (const row of page.messages) {
    const messageId = row.index - offset;
    if (!Number.isSafeInteger(messageId) || messageId < 0 || typeof row.mes !== "string" || row.is_system) continue;
    const created = messageId >= previousTotal;
    if (row.is_user) {
      if (admission.type === "normal" && admission.hasUserInput && created && row.index < firstReply) users.push({ index: row.index, messageId, event: "user_message_rendered" });
      if (evidence.has(row.index)) return [];
      continue;
    }
    const committed = evidence.get(row.index), prior = previous.get(messageId);
    if (!committed || row.is_user !== false || (!created && (admission.type === "normal" || !prior || rawMessage(prior) === rawMessage(row)))) continue;
    if (committed.message) {
      const expected = committed.message;
      const text = admission.type === "continue" ? `${prior?.mes ?? ""}${expected.mes}` : expected.mes;
      if (row.mes !== text || row.name !== expected.name) return [];
      const extra = isRecord(expected.extra) ? expected.extra : null;
      if (extra && typeof extra.reasoning === "string" && row.extra?.reasoning !== (admission.type === "continue" ? String(prior?.extra?.reasoning ?? "") : "") + extra.reasoning) return [];
      if (extra?.reasoning_signature !== undefined && row.extra?.reasoning_signature !== extra.reasoning_signature) return [];
    } else if (row.original_avatar !== committed.member || (admission.type !== "continue" && row.extra?.gen_id !== progress?.generationId)) continue;
    replies.push({ index: row.index, messageId, event: "character_message_rendered" });
  }
  // Tool-call rows are not rendered-generation notifications. Never guess that the row before the final reply is the user.
  if (users.length !== 1 || (!evidence.size && page.total - offset !== previousTotal + 1)) users.length = 0;
  if (evidence.size && !replies.length) return [];
  return [...users, ...replies];
}

/** A bound receipt is observation only unless this exact POST freshly completed. */
function freshReceipt(value: unknown, eventId: string): boolean {
  if (!isRecord(value) || Object.keys(value).some(key => !["emitted", "listeners", "admitted", "eventId", "status"].includes(key)) ||
      value.eventId !== eventId || typeof value.emitted !== "boolean" || typeof value.admitted !== "boolean" || typeof value.status !== "string" ||
      (value.listeners !== undefined && (!Number.isSafeInteger(value.listeners) || Number(value.listeners) < 0))) throw Error("The server returned an invalid Tavern Helper rendered-event receipt. No event was retried.");
  if (value.admitted === true && value.status === "done" && value.emitted === true && typeof value.listeners === "number") return true;
  if (value.admitted === false && value.emitted === false && ["running", "done", "error", "cancelled"].includes(value.status)) return false;
  throw Error("The server returned an invalid Tavern Helper rendered-event receipt. No event was retried.");
}

/** Local admission and a committed DOM publication are both required; transcript reads alone do nothing. */
export function createNativeRenderedEvents(options: { api: Api; selection: NativeRenderedSelection; isCurrent: () => boolean; onError: (cause: unknown) => void }): NativeRenderedEvents {
  const selection = { ...options.selection }, lifetime = new AbortController();
  let prepared: Capture | null = null, admitted: Admission | null = null, pending: Ticket | null = null, version = 0;
  let view: { page: Page | null; container: HTMLElement | null; visible: boolean } | null = null;
  const active = () => !lifetime.signal.aborted && options.isCurrent();
  const invalidatePublication = () => { pending = null; view = null; version++; };
  const cancel = () => { prepared = null; admitted = null; invalidatePublication(); };
  const currentView = (ticket: Ticket) => active() && ticket.version === version && view?.page === ticket.page && view.visible && Boolean(view.container?.isConnected);
  const currentNode = (ticket: Ticket, candidate: Candidate, element: HTMLElement) => currentView(ticket) && element.isConnected && Boolean(view?.container?.contains(element)) && element.dataset.displayIndex === String(candidate.index);
  const publish = async (ticket: Ticket, nodes: { candidate: Candidate; element: HTMLElement }[]) => {
    try {
      for (const { candidate, element } of nodes) {
        if (!currentNode(ticket, candidate, element)) return;
        const status = assertTavernHelperRuntimeStatus(await options.api<unknown>(ROOT, { signal: lifetime.signal }));
        if (!currentNode(ticket, candidate, element) || !matchesRuntime(status, selection, ticket.admission.executionId)) return;
        const eventId = globalThis.crypto.randomUUID();
        const receipt = await options.api<unknown>(`${ROOT}/events`, {
          method: "POST", signal: lifetime.signal,
          body: JSON.stringify({ executionId: ticket.admission.executionId, selection, eventId, event: candidate.event,
            args: candidate.event === "user_message_rendered" ? [candidate.messageId] : [candidate.messageId, ticket.admission.type] }),
        });
        if (!currentNode(ticket, candidate, element)) return;
        if (!freshReceipt(receipt, eventId)) return;
      }
    } catch (cause) {
      if (currentView(ticket)) options.onError(cause);
    }
  };
  return {
    async capture(type, input, readBefore) {
      cancel();
      if (!active() || (type !== "normal" && type !== "regenerate" && type !== "continue")) return null;
      const capturedVersion = version;
      try {
        const status = assertTavernHelperRuntimeStatus(await options.api<unknown>(ROOT, { signal: lifetime.signal }));
        if (!active() || capturedVersion !== version || !matchesRuntime(status, selection)) return null;
        const before = await readBefore(lifetime.signal);
        if (!active() || capturedVersion !== version) return null;
        if (typeof before.headerPresent !== "boolean") return null;
        prepared = { type, hasUserInput: Boolean(input), executionId: status.executionId, before };
        return prepared;
      } catch (cause) {
        if (active() && capturedVersion === version) options.onError(cause);
        return null;
      }
    },
    admitted(capture: Capture | null, receipt: { requestId?: unknown; idempotent?: unknown }) {
      if (!active() || !capture || capture !== prepared) return;
      prepared = null;
      if (receipt.idempotent === false && typeof receipt.requestId === "string" && receipt.requestId) admitted = { ...capture, requestId: receipt.requestId };
    },
    completed(outcome, page) {
      if (!active() || !admitted || outcome.requestId !== admitted.requestId) return;
      const admission = admitted; admitted = null;
      if (outcome.status !== "done" || outcome.committed !== true || outcome.drained !== true || outcome.restored === true || outcome.type !== admission.type ||
          outcome.targetKind !== selection.kind || outcome.characterId !== selection.id || outcome.chatId !== selection.chatId) return;
      const candidates = candidatesFor(admission, outcome, page, selection.kind === "group");
      if (candidates.length) pending = { page, admission, candidates, version };
    },
    committed(page: Page | null, container: HTMLElement | null, visible: boolean) {
      if (!visible) { cancel(); return; }
      if (view && (view.page !== page || view.container !== container)) invalidatePublication();
      view = { page, container, visible };
      const ticket = pending;
      if (!ticket) return;
      // Consume synchronously, before status reads or event POSTs (including StrictMode replay).
      pending = null;
      if (!currentView(ticket) || !container) return;
      const nodes = new Map(Array.from(container.querySelectorAll<HTMLElement>(".message-text[data-display-index]"), element => [Number(element.dataset.displayIndex), element]));
      const rendered = ticket.candidates.flatMap(candidate => {
        const element = nodes.get(candidate.index);
        return element && currentNode(ticket, candidate, element) ? [{ candidate, element }] : [];
      });
      void publish(ticket, rendered);
    },
    cancel,
    invalidatePublication,
    dispose() { cancel(); lifetime.abort(); },
  };
}
