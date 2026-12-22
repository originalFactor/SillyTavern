"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { Character } from "@/lib/api";
import type { ApiRequestInit } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { PresetCatalog } from "@/lib/presets";
import { assertTavernHelperSnapshot, isRecord, tavernHelperScriptTrees, type TavernHelperTarget, type TavernHelperSnapshot } from "@/lib/tavern-helper";

type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
export type ScriptTransferRequest = {
  source: TavernHelperTarget & { expectedRevision: string };
  id: string;
  name: string;
  folder: boolean;
};

export function ScriptTransferDialog({ request, api, presets, characters, onAttempt, onClose }: {
  request: ScriptTransferRequest;
  api: Api;
  presets: PresetCatalog | null;
  characters: Character[];
  onAttempt(): void;
  onClose(result?: "saved" | "failed"): void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const [scope, setScope] = useState<TavernHelperTarget["scope"]>(request.source.scope === "global" ? "preset" : "global");
  const [presetName, setPresetName] = useState(presets?.activeName ?? presets?.presets[0]?.name ?? "");
  const [characterId, setCharacterId] = useState(characters[0]?.id ?? "");
  const [mode, setMode] = useState<"copy" | "move">(request.folder ? "move" : "copy");
  const [inspected, setInspected] = useState<TavernHelperSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<"saved" | "failed">();
  useLayoutEffect(() => {
    mounted.current = true;
    const node = dialog.current;
    node?.showModal();
    cancel.current?.focus();
    return () => { mounted.current = false; node?.close(); };
  }, []);
  const target: TavernHelperTarget | null = scope === "global" ? { scope }
    : scope === "preset" ? (presetName ? { scope, presetName } : null)
      : characterId ? { scope, characterId } : null;
  const resetInspection = () => { setInspected(null); setError(""); };
  const inspect = async () => {
    if (!target || busy || outcome) return;
    setBusy(true); setError("");
    try {
      const query = new URLSearchParams(target);
      const snapshot = assertTavernHelperSnapshot(await api<unknown>(`/tavern-helper?${query}`));
      if (!mounted.current) return;
      if (snapshot.scope !== target.scope) throw Error(t("The server returned a different destination library."));
      tavernHelperScriptTrees(snapshot.data, snapshot.scope);
      setInspected(snapshot);
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : t("Could not inspect the destination library.")); }
    finally { if (mounted.current) setBusy(false); }
  };
  const transfer = async () => {
    if (!target || !inspected || busy || outcome) return;
    setBusy(true); setError("");
    // From this point a lost response is not permission to replay the mutation.
    onAttempt();
    try {
      const result = await api<unknown>("/tavern-helper/scripts/transfer", {
        method: "POST", body: JSON.stringify({ mode, id: request.id, source: request.source, target: { ...target, expectedRevision: inspected.revision } }),
      });
      if (!mounted.current) return;
      if (!isRecord(result) || result.mode !== mode || result.source !== request.source.scope || result.target !== target.scope
        || result.id !== request.id || typeof result.scriptId !== "string" || !result.scriptId || typeof result.revision !== "string" || result.requiresReview !== true) {
        throw Error(t("The transfer response could not be verified."));
      }
      setOutcome("saved");
    } catch (cause) {
      if (mounted.current) { setOutcome("failed"); setError(cause instanceof Error ? cause.message : t("The transfer outcome could not be confirmed.")); }
    } finally { if (mounted.current) setBusy(false); }
  };
  const close = () => { if (!busy) onClose(outcome); };
  return <dialog ref={dialog} className="native-display-popup native-display-result-dialog" aria-labelledby="helper-transfer-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <h2 id="helper-transfer-title">{t("Transfer saved scripts")}</h2>
    <div className="native-display-popup-content">
      <p>{request.name}</p>
      <p>{t("This transfers the saved tree, not an editor draft. Copy creates a new disabled script; move preserves identities, data, buttons and enabled states.")}</p>
      <fieldset disabled={busy || Boolean(outcome)}>
        <legend>{t("Destination library")}</legend>
        <label className="field">{t("Destination scope")}<select aria-label={t("Destination scope")} value={scope} onChange={event => { setScope(event.target.value as typeof scope); resetInspection(); }}>
          {request.source.scope !== "global" && <option value="global">{t("Global")}</option>}
          {request.source.scope !== "preset" && <option value="preset">{t("Chat Completion preset")}</option>}
          {request.source.scope !== "character" && <option value="character">{t("Character")}</option>}
        </select></label>
        {scope === "preset" && <label className="field">{t("Destination preset")}<select aria-label={t("Destination preset")} value={presetName} onChange={event => { setPresetName(event.target.value); resetInspection(); }}>
          <option value="">{t("Choose a preset")}</option>
          {presets?.presets.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select></label>}
        {scope === "character" && <label className="field">{t("Destination character")}<select aria-label={t("Destination character")} value={characterId} onChange={event => { setCharacterId(event.target.value); resetInspection(); }}>
          <option value="">{t("Choose a character")}</option>
          {characters.map(item => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}
        </select></label>}
        <label className="field">{t("Transfer operation")}<select aria-label={t("Transfer operation")} value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
          {!request.folder && <option value="copy">{t("Copy")}</option>}
          <option value="move">{t("Move")}</option>
        </select></label>
        <button type="button" className="secondary-btn" disabled={!target} onClick={() => void inspect()}>{t("Inspect destination")}</button>
      </fieldset>
      {inspected && <p>{t("Inspected destination: {name} ({count} root trees)", { name: inspected.name, count: tavernHelperScriptTrees(inspected.data, inspected.scope).length })}</p>}
      {error && <p role="alert" className="resource-warning">{error}</p>}
      {outcome === "saved" && <p role="status">{t("Script transfer saved. Reload both libraries and review the changed code before execution.")}</p>}
      {outcome === "failed" && <p className="resource-warning">{t("The transfer was not retried. Close this dialog and reload both libraries; inspect any partial outcome before another transfer.")}</p>}
    </div>
    <div className="native-display-popup-actions">
      <button ref={cancel} autoFocus type="button" className="secondary-btn" disabled={busy} onClick={close}>{outcome ? t("Close transfer") : t("Cancel transfer")}</button>
      {!outcome && <button type="button" className="primary-btn" disabled={busy || !inspected || !target} onClick={() => void transfer()}>{busy ? t("Working…") : t("Confirm transfer")}</button>}
    </div>
  </dialog>;
}
