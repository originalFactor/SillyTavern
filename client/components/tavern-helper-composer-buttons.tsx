"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiRequestInit } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { assertTavernHelperRuntimeStatus, type TavernHelperRuntimeStatus } from "@/lib/tavern-helper";

type Selection = { kind: "character" | "group"; id: string; chatId: string };
type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;

export function TavernHelperComposerButtons({ api, selection, disabled, onRuntimeActiveChange }: { api: Api; selection: Selection; disabled: boolean; onRuntimeActiveChange?: (active: boolean) => void }) {
  const { t } = useI18n();
  const [runtime, setRuntime] = useState<TavernHelperRuntimeStatus | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const lifetime = useRef<AbortController | null>(null), pending = useRef(false), readSequence = useRef(0);
  const refresh = useCallback(async () => {
    const owner = lifetime.current;
    if (!owner || owner.signal.aborted) return;
    const sequence = ++readSequence.current;
    try {
      const next = assertTavernHelperRuntimeStatus(await api<unknown>("/tavern-helper/runtime", { signal: owner.signal }));
      if (!owner.signal.aborted && sequence === readSequence.current) setRuntime(next);
    } catch (cause) {
      if (!owner.signal.aborted && sequence === readSequence.current) { setRuntime(null); setError(cause instanceof Error ? cause.message : String(cause)); }
    }
  }, [api]);
  useEffect(() => {
    const owner = new AbortController(); lifetime.current = owner;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden && !pending.current) await refresh();
      if (!owner.signal.aborted) timer = setTimeout(() => void poll(), 1500);
    };
    void poll();
    return () => { owner.abort(); clearTimeout(timer); };
  }, [refresh]);
  const activeRuntime = runtime && runtime.available && runtime.mode === "native" && runtime.active && typeof runtime.executionId === "string" ? runtime : null;
  const selected = activeRuntime?.selection;
  const active = activeRuntime !== null && selected?.chatId === selection.chatId &&
    (selection.kind === "group" ? selected.groupId === selection.id && !selected.characterId : selected.characterId === selection.id && !selected.groupId);
  const reportedActive = useRef<boolean | null>(null);
  useEffect(() => {
    if (reportedActive.current === active) return;
    reportedActive.current = active;
    onRuntimeActiveChange?.(active);
  }, [active, onRuntimeActiveChange]);
  const send = async (scriptKey: string, instanceId: string, buttonName: string) => {
    const owner = lifetime.current;
    if (!owner || owner.signal.aborted || pending.current || disabled || !active || !activeRuntime) return;
    const executionId = activeRuntime.executionId;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try {
      await api(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/buttons/${encodeURIComponent(buttonName)}`, {
        method: "POST", body: JSON.stringify({ executionId, instanceId, selection }), signal: owner.signal,
      });
      if (!owner.signal.aborted) setNotice("Script button event sent.");
    } catch (cause) {
      if (!owner.signal.aborted) { setError(cause instanceof Error ? cause.message : String(cause)); setNotice("Button delivery failed or is uncertain. Inspect script state before clicking again; no click was retried."); }
    } finally {
      if (!owner.signal.aborted) { await refresh(); pending.current = false; setBusy(false); }
    }
  };
  return <section aria-label={t("Script buttons")} aria-busy={busy}>
    <div className="resource-actions">
      <button type="button" className="secondary-btn" disabled={busy} onClick={() => { setError(""); setNotice(""); void refresh(); }}>{t("Refresh script buttons")}</button>
      {active ? activeRuntime.scripts.map(script => script.state === "running" && <div key={script.key} className="helper-runtime-buttons" role="group" aria-label={script.name}>
        {script.buttons.map((button, index) => button.visible && <button type="button" className="secondary-btn" key={`${button.name}-${index}`} aria-label={`${script.name}: ${button.name}`} disabled={busy || disabled}
          onPointerDown={event => event.preventDefault()} onClick={event => { event.preventDefault(); event.stopPropagation(); void send(script.key, script.instanceId, button.name); }}>{button.name}</button>)}
      </div>) : <span className="resource-help">{t("Script buttons are unavailable for this conversation. Select and start its native runtime in Tavern Helper data.")}</span>}
    </div>
    {error && <p role="alert" className="resource-warning">{t(error)}</p>}
    {notice && <p role="status" className="resource-help">{t(notice)}</p>}
  </section>;
}
