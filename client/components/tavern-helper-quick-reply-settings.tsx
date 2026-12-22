"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, type ApiRequestInit } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { loadQuickReplySettings, parseQuickReplySettings, saveQuickReplySettings, type QuickReplySettingsDocument } from "@/lib/tavern-helper-quick-reply-settings";
import { Button } from "./ui/button";

type Props = { api: <T>(path: string, init?: ApiRequestInit) => Promise<T>; disabled: boolean; onDirtyChange: (dirty: boolean) => void };

/** Account configuration is separate from execution approval and chat-local links. */
export function TavernHelperQuickReplySettings({ api, disabled, onDirtyChange }: Props) {
  const { t } = useI18n();
  const [document, setDocument] = useState<QuickReplySettingsDocument | null>(null);
  const [draft, setDraft] = useState("");
  const [baseline, setBaseline] = useState("");
  const [busy, setBusy] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const dirty = document !== null && draft !== baseline;
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => { request.current?.abort(); onDirtyChange(false); }, [onDirtyChange]);

  const update = async (save: boolean) => {
    if (request.current || disabled || save && (!document || needsReload)) return;
    if (!save && dirty && !window.confirm(t("Discard the unsaved QuickReply configuration draft and reload?"))) return;
    let settings;
    if (save) {
      try { settings = parseQuickReplySettings(draft); }
      catch (cause) { setError(cause instanceof Error ? cause.message : t("Invalid JSON.")); return; }
    }
    const controller = new AbortController(); request.current = controller;
    setBusy(true); setError(""); setMessage("");
    try {
      const next = save ? await saveQuickReplySettings(api, document!, settings!, controller.signal) : await loadQuickReplySettings(api, controller.signal);
      if (controller.signal.aborted) return;
      const text = JSON.stringify(next.settings, null, 2);
      setDocument(next); setDraft(text); setBaseline(text); setNeedsReload(false);
      setMessage(t(save ? "QuickReply configuration saved. No replies were executed." : "QuickReply configuration loaded."));
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (save && (!(cause instanceof ApiError) || cause.status === 409 || cause.status >= 500)) setNeedsReload(true);
      setError(cause instanceof Error ? cause.message : t("QuickReply configuration could not be read or saved."));
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <details className="advanced-json quick-reply-settings">
    <summary>{t("QuickReply account configuration")}</summary>
    <section aria-label={t("QuickReply account configuration")} aria-busy={busy}>
      <p className="resource-help">{t("Edit QuickReply enablement, button presentation and ordered global/character set links. Duplicate links are retained. Saving does not run replies or authorize automation; chat-local links are unchanged.")}</p>
      <div className="resource-actions">
        <Button type="button" variant="outline" disabled={busy || disabled} onClick={() => void update(false)}>{t(document ? "Reload QuickReply configuration" : "Load QuickReply configuration")}</Button>
        <Button type="button" disabled={busy || disabled || !dirty || needsReload} onClick={() => void update(true)}>{t("Save QuickReply configuration")}</Button>
      </div>
      {document && <label className="field">{t("QuickReply configuration JSON")}
        <textarea aria-label={t("QuickReply configuration JSON")} rows={20} spellCheck={false} disabled={busy || disabled} value={draft} onChange={event => { setDraft(event.target.value); setMessage(""); }}/>
      </label>}
      {document?.warnings.map((warning, index) => <p className="resource-warning" key={index}>{warning}</p>)}
      {needsReload && <p className="resource-warning" role="status">{t("The configuration changed or the save outcome is uncertain. Your draft is retained. Inspect server state and explicitly reload before another save; nothing will be retried.")}</p>}
      {error && <p className="resource-warning" role="alert">{error}</p>}
      {message && <p className="resource-help" role="status">{message}</p>}
    </section>
  </details>;
}
