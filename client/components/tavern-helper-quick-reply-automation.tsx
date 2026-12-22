"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiRequestInit } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  armQuickReplyStartup, loadQuickReplyStartup, quickReplyStartupArmInput, stopQuickReplyStartup,
  QUICK_REPLY_AUTOMATIC_EVENTS, type QuickReplyAutomaticEvent, type QuickReplyStartupStatus, type QuickReplyStartupTarget,
} from "@/lib/tavern-helper-quick-reply-automation";

type Props = {
  api: <T>(path: string, init?: ApiRequestInit) => Promise<T>;
  executionId?: string;
  target?: QuickReplyStartupTarget;
  disabled: boolean;
};

/** Keyed by runtime lifetime or connected conversation; inspection never grants execution. */
export function TavernHelperQuickReplyAutomation({ api, executionId, target, disabled }: Props) {
  const { t } = useI18n();
  const [status, setStatus] = useState<QuickReplyStartupStatus | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [events, setEvents] = useState<QuickReplyAutomaticEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [needsInspection, setNeedsInspection] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const request = useCallback(async (action: "review" | "observe" | "arm" | "stop", current: QuickReplyStartupStatus | null = null) => {
    if (inFlight.current || disabled) return;
    inFlight.current = true;
    setBusy(true);
    if (action !== "observe") { setError(""); setConfirmed(false); }
    try {
      let next: QuickReplyStartupStatus;
      if (action === "arm") {
        if (!current) throw Error("Inspect startup replies before execution.");
        next = await armQuickReplyStartup(api, quickReplyStartupArmInput(current, crypto.randomUUID(), true, events));
      } else if (action === "stop") {
        if (!current?.controller || !current.executionId) throw Error("Inspect the current automation owner before stopping it.");
        next = await stopQuickReplyStartup(api, current.executionId, current.controller.activationId);
      } else {
        next = await loadQuickReplyStartup(api, action === "review" ? executionId : current?.executionId ?? executionId, action === "review", target);
      }
      if (!alive.current) return;
      setStatus(previous => next.plan || !previous?.plan ? next : { ...next, plan: previous.plan });
      if (action === "review") { setNeedsInspection(false); setError(""); setEvents([]); }
    } catch (cause) {
      if (!alive.current) return;
      setConfirmed(false);
      setNeedsInspection(true);
      const message = cause instanceof Error ? cause.message : "QuickReply startup request failed.";
      setError(action === "arm" ? `${message} ${t("The request may already have executed. Review current status before issuing any new execution; this client will not retry it.")}` : message);
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }, [api, disabled, events, executionId, target, t]);

  useEffect(() => {
    if (disabled || busy || needsInspection || !["running", "listening"].includes(status?.controller?.status ?? "")) return;
    const timer = window.setTimeout(() => { void request("observe", status); }, 750);
    return () => window.clearTimeout(timer);
  }, [busy, disabled, needsInspection, request, status]);

  const running = status?.controller?.status === "running" || status?.controller?.status === "listening";
  const plan = status?.plan;
  const canApprove = Boolean(plan?.enabled && (plan.replies.length || events.some(event => plan.events[event].length)) && !running && !needsInspection && !busy && !disabled);
  const reviewed = plan ? [{ name: "Startup", replies: plan.replies }, ...events.map(event => ({ name: event, replies: plan.events[event] }))] : [];
  const selection = status?.selection;
  return <section className="quick-reply-startup" aria-label={t("QuickReply startup automation")} aria-busy={busy}>
    <h3>{t("QuickReply startup automation")}</h3>
    <p className="resource-help">{t("Explicit opt-in for one startup batch and optional automatic events in this native runtime. Reading settings, importing replies or emitting APP_READY does not arm it. Selected events stay active until stopped or the runtime context changes.")}</p>
    <p className="resource-warning">{t("Approved replies can execute Slash commands, change stored data and incur provider charges. Plain-text sends still require a separate exact-message confirmation in the connected conversation. Leaving this panel does not stop an accepted batch.")}</p>
    {!target && <p className="resource-help">{t("For composer or sending replies, open the target conversation, connect native display, and use its QuickReply startup controls.")}</p>}
    <div className="resource-actions">
      <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void request("review")}>{t("Review startup replies")}</button>
      <button type="button" className="secondary-btn" disabled={disabled || busy || !running} onClick={() => void request("stop", status)}>{t("Stop startup automation")}</button>
    </div>
    {status && <>
      <p className="resource-help">{t("Runtime")}: <code>{status.executionId}</code><br/>{t("Target")}: {selection?.characterId ?? selection?.groupId ?? t("No conversation selected")}{selection?.chatId ? ` / ${selection.chatId}` : ""}{selection?.presetName ? ` · ${selection.presetName}` : ""}</p>
      {status.controller && <p className="resource-help" role="status">{t("Startup automation")}: {status.controller.status} · {status.controller.completed}/{status.controller.total} · <code>{status.controller.activationId}</code></p>}
      {status.controller?.diagnostics.length ? <details><summary>{t("Startup diagnostics")} ({status.controller.diagnostics.length})</summary><ul>{status.controller.diagnostics.map((message, index) => <li key={index}>{message}</li>)}</ul></details> : null}
    </>}
    {plan && <>
      <p className="resource-help">{t("Startup plan SHA-256")}: <code>{plan.revision}</code></p>
      {!plan.enabled && <p className="resource-warning" role="note">{t("QuickReply is disabled in the source settings. This independent execution approval does not enable it.")}</p>}
      <p className="resource-help">{t("Startup reply occurrences")}: {plan.replies.length}. {t("Global, conversation and character links retain their order and duplicates; automatic execution does not insert your existing draft.")}</p>
      <fieldset disabled={running || needsInspection || busy || disabled}>
        <legend>{t("Optional automatic events (off by default)")}</legend>
        {QUICK_REPLY_AUTOMATIC_EVENTS.map(event => <label className="check-field" key={event}>
          <input type="checkbox" checked={events.includes(event)} onChange={change => { const checked = change.target.checked; setConfirmed(false); setEvents(previous => checked ? QUICK_REPLY_AUTOMATIC_EVENTS.filter(item => item === event || previous.includes(item)) : previous.filter(item => item !== event)); }}/>
          {t(event === "user" ? "User message rendered" : event === "ai" ? "Character message rendered" : event === "chatChanged" ? "Chat changed" : event === "groupMemberDraft" ? "Group member drafted" : event === "newChat" ? "New chat created" : event === "beforeGeneration" ? "Before generation" : "World Info activated")} ({plan.events[event].length})
        </label>)}
      </fieldset>
      {reviewed.map(bucket => <div key={bucket.name}><p className="resource-help">{bucket.name}: {bucket.replies.length}</p>{bucket.replies.map((reply, index) => <details key={`${reply.scope}-${reply.linkIndex}-${reply.replyIndex}-${index}`}>
        <summary>{index + 1}. {reply.scope} · {reply.setName}.{reply.label}</summary>
        <p className="resource-help">{t("Link")}: {reply.linkIndex + 1} · {t("Reply")}: {reply.replyIndex + 1} · {reply.disableSend ? t("Draft only") : t("Send enabled")} · {t("Prevent nested auto-execute")}: {String(reply.preventAutoExecute)}</p>
        {reply.automationId && <p className="resource-help">automationId: <code>{reply.automationId}</code></p>}
        {reply.message ? <pre className="safe-pre">{reply.message}</pre> : <p className="resource-help">{t("Empty reply: no operation.")}</p>}
      </details>)}</div>)}
      <label className="check-field"><input type="checkbox" checked={confirmed} disabled={!canApprove} onChange={event => setConfirmed(event.target.checked)}/>{events.length ? t("I reviewed these replies and allow startup once plus the selected automatic events until stopped or context changes.") : t("I reviewed these startup replies and allow them to execute once in this runtime.")}</label>
      <button type="button" className="secondary-btn" disabled={!canApprove || !confirmed} onClick={() => { if (confirmed && canApprove) void request("arm", status); }}>{t("Run approved startup replies")}</button>
    </>}
    {error && <p className="resource-warning" role="alert">{error}</p>}
  </section>;
}
