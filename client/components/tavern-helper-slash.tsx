"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { cancelSlashCommand, executeSlashCommand, loadSlashCatalog, readSlashCommand, slashTerminal, type SlashApi, type SlashCatalog, type SlashIdentity, type SlashSnapshot } from "@/lib/tavern-helper-slash";

export function RuntimeScriptSlash({ api, scriptKey, refreshKey, disabled }: {
  api: SlashApi;
  scriptKey: string;
  refreshKey: number;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<SlashCatalog | null>(null);
  const [command, setCommand] = useState("");
  const [intent, setIntent] = useState<SlashIdentity | null>(null);
  const [snapshot, setSnapshot] = useState<SlashSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [inspection, setInspection] = useState(0);
  const request = useRef<AbortController | null>(null);
  const intentRef = useRef<SlashIdentity | null>(null);

  useEffect(() => {
    if (!open || disabled) return;
    const controller = new AbortController();
    setLoading(true);
    setCatalog(null);
    void loadSlashCatalog(api, scriptKey, controller.signal)
      .then(value => { if (!controller.signal.aborted) setCatalog(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not inspect native Slash commands."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, disabled, open, refreshKey, inspection, scriptKey]);
  useEffect(() => () => request.current?.abort(), []);

  const action = async (operation: (signal: AbortSignal) => Promise<SlashSnapshot>) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const next = await operation(controller.signal);
      if (!controller.signal.aborted) setSnapshot(next);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof ApiError && cause.status === 404
        ? "No Slash admission was found in this script instance. No command was replayed."
        : cause instanceof Error ? cause.message : "The Slash outcome is unconfirmed. Inspect it before issuing another command.");
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const run = () => {
    if (intentRef.current || request.current || !catalog || disabled || loading || !command.trim()) return;
    const pending = { scriptKey, instanceId: catalog.instanceId, commandId: crypto.randomUUID() };
    intentRef.current = pending;
    setIntent(pending);
    setSnapshot(null);
    setAcknowledged(false);
    void action(signal => executeSlashCommand(api, catalog, pending.commandId, command, signal));
  };
  const terminal = snapshot ? slashTerminal(snapshot) : false;
  const changedOwner = !!intent && !!catalog && intent.instanceId !== catalog.instanceId;

  return <div className="helper-script-log-controls">
    <button type="button" className="secondary-btn" aria-expanded={open} disabled={busy || (!open && disabled)} onClick={() => setOpen(value => !value)}>{open ? t("Hide Slash") : t("Slash commands")}</button>
    {open && <section className="helper-slash" aria-label={t("Native Slash commands")} aria-busy={busy || loading}>
      <p className="resource-help">{t("Commands can change saved variables. Cancellation stops later commands; earlier effects are not rolled back.")}</p>
      {error && <p className="resource-warning" role="alert">{t(error)}</p>}
      {loading && <p role="status">{t("Inspecting native Slash commands…")}</p>}
      {catalog && <details className="advanced-json"><summary>{t("Supported commands")} ({catalog.commands.length})</summary><pre className="safe-pre">{catalog.commands.map(item => `/${item.name}${item.aliases.length ? ` (${item.aliases.map(alias => `/${alias}`).join(", ")})` : ""}`).join("\n")}</pre></details>}
      <label className="field">{t("Slash command")}
        <textarea className="resource-json helper-slash-input" aria-label={t("Slash command")} rows={4} spellCheck={false} autoCapitalize="off" autoCorrect="off" maxLength={catalog?.limits.maxInputLength ?? 262_144} disabled={disabled || busy || !!intent} value={command} onChange={event => setCommand(event.target.value)}/>
      </label>
      <div className="resource-actions">
        <button type="button" className="primary-btn" disabled={disabled || busy || loading || !catalog || !!intent || !command.trim()} onClick={run}>{t("Run Slash")}</button>
        <button type="button" className="secondary-btn" disabled={disabled || busy || loading} onClick={() => setInspection(value => value + 1)}>{t("Inspect script instance")}</button>
        {intent && <>
          <button type="button" className="secondary-btn" disabled={disabled || busy} onClick={() => void action(signal => readSlashCommand(api, intent, signal))}>{t("Inspect outcome")}</button>
          {!terminal && <button type="button" className="secondary-btn" disabled={disabled || busy || changedOwner} onClick={() => void action(signal => cancelSlashCommand(api, intent, signal))}>{t("Cancel Slash")}</button>}
        </>}
      </div>
      {intent && <>
        <p className="resource-help">{t("Command ID")}: <code>{intent.commandId}</code></p>
        {snapshot ? <div role="status">
          <p>{t("Slash status")}: {snapshot.status}</p>
          {snapshot.error && <p className="resource-warning">{snapshot.error.message}</p>}
          {snapshot.result && <pre className="safe-pre" aria-label={t("Slash result")}>{snapshot.result.pipe}</pre>}
          {snapshot.result?.isError && <p className="resource-warning">{snapshot.result.errorMessage}</p>}
          {snapshot.result?.isAborted && <p className="resource-warning">{snapshot.result.abortReason}</p>}
        </div> : <p className="resource-warning" role="status">{t("The outcome is unconfirmed. Inspect it; commands are never resent automatically.")}</p>}
        {changedOwner && <p className="resource-warning">{t("The script instance changed. Its earlier outcome is no longer observable here; it will not be replayed.")}</p>}
        {!terminal && <label className="check-field"><input type="checkbox" checked={acknowledged} disabled={busy} onChange={event => setAcknowledged(event.target.checked)}/>{t("I accept that this outcome may be partial or unobserved. Dismissing it does not cancel or replay it.")}</label>}
        <button type="button" className="secondary-btn" disabled={busy || (!terminal && !acknowledged)} onClick={() => { intentRef.current = null; setIntent(null); setSnapshot(null); setAcknowledged(false); setError(""); }}>{t("Dismiss outcome")}</button>
      </>}
    </section>}
  </div>;
}
