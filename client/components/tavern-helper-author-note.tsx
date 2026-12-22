"use client";

import { useEffect, useRef, useState } from "react";
import type { ApiError, ApiRequestInit } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { TavernHelperRuntimeSelection } from "@/lib/tavern-helper";

type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
type Note = { prompt: string; depth: number; interval: number; position: 0 | 1 | 2; role: 0 | 1 | 2 };
type Document = { value: Note; revision: string };
const blank: Note = { prompt: "", depth: 4, interval: 1, position: 1, role: 0 };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function parseDocument(value: unknown): Document {
  if (!object(value) || !object(value.value) || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) throw Error("Invalid Author's Note response.");
  const note = value.value;
  if (typeof note.prompt !== "string" || typeof note.depth !== "number" || !Number.isFinite(note.depth) || typeof note.interval !== "number" || !Number.isFinite(note.interval)
    || ![0, 1, 2].includes(note.position as number) || ![0, 1, 2].includes(note.role as number)) throw Error("Invalid Author's Note values.");
  return { revision: value.revision, value: { prompt: note.prompt, depth: note.depth, interval: note.interval, position: note.position as Note["position"], role: note.role as Note["role"] } };
}
function route(selection: TavernHelperRuntimeSelection) {
  if (!selection.chatId) return null;
  if (selection.groupId) return `/groups/${encodeURIComponent(selection.groupId)}/chats/${encodeURIComponent(selection.chatId)}/author-note`;
  if (selection.characterId) return `/chats/${encodeURIComponent(selection.chatId)}/author-note?characterId=${encodeURIComponent(selection.characterId)}`;
  return null;
}

export function TavernHelperAuthorNote({ api, selection, disabled = false, supported = true, onDirtyChange }: { api: Api; selection: TavernHelperRuntimeSelection; disabled?: boolean; supported?: boolean; onDirtyChange?: (dirty: boolean) => void }) {
  const { t } = useI18n();
  const [document, setDocument] = useState<Document | null>(null);
  const [draft, setDraft] = useState<Note>(blank);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const target = route(selection);
  const targetRef = useRef(target);
  targetRef.current = target;
  const dirty = !!document && JSON.stringify(document.value) !== JSON.stringify(draft);

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!target || !supported) { setBusy(false); setDocument(null); setDraft(blank); setError(""); setMessage(""); return; }
    const controller = new AbortController();
    setBusy(true); setError(""); setMessage("");
    void api<unknown>(target, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      const loaded = parseDocument(value); setDocument(loaded); setDraft(loaded.value);
    }).catch(cause => {
      if (!controller.signal.aborted) { setDocument(null); setError(cause instanceof Error ? cause.message : t("Could not load Author's Note.")); }
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [api, reloadKey, supported, t, target]);

  const save = async () => {
    if (!target || !supported || !document || busy || disabled) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const saved = parseDocument(await api<unknown>(target, { method: "PUT", body: JSON.stringify({ expectedRevision: document.revision, note: draft }) }));
      if (targetRef.current === target) { setDocument(saved); setDraft(saved.value); setMessage(t("Author's Note saved.")); }
    } catch (cause) {
      if (targetRef.current === target) {
        setError(cause instanceof Error ? cause.message : t("Could not save Author's Note."));
        if ((cause as ApiError)?.status === 409) setMessage(t("Your draft is retained. Reload the selected chat to inspect its current note before saving again."));
      }
    } finally { if (targetRef.current === target) setBusy(false); }
  };

  return <section className="settings-card helper-author-note" aria-label={t("Author's Note")} aria-busy={busy}>
    <div className="resource-actions">
      <div><h2>{t("Author's Note")}</h2><p className="resource-help">{t("Edit the selected conversation's note, insertion frequency and prompt placement. These values are saved in that chat.")}</p></div>
      <button type="button" className="secondary-btn" disabled={busy || disabled || !target} onClick={() => setReloadKey(value => value + 1)}>{t("Reload note")}</button>
    </div>
    {!target ? <p className="resource-help" role="status">{t("Select a character or group conversation to edit its note.")}</p> : !supported ? <p className="resource-warning" role="status">{t("Author's Note editing is not supported for this conversation.")}</p> : <>
      <label className="field">{t("Note text")}<textarea className="resource-text" rows={5} disabled={busy || disabled || !document} value={draft.prompt} onChange={event => setDraft(value => ({ ...value, prompt: event.target.value }))}/></label>
      <div className="form-grid">
        <label className="field">{t("Insertion frequency")}<input type="number" min={0} max={10000} step="any" disabled={busy || disabled || !document} value={draft.interval} onChange={event => setDraft(value => ({ ...value, interval: Number(event.target.value) }))}/></label>
        <label className="field">{t("Insertion depth")}<input type="number" min={0} max={10000} step="any" disabled={busy || disabled || !document} value={draft.depth} onChange={event => setDraft(value => ({ ...value, depth: Number(event.target.value) }))}/></label>
        <label className="field">{t("Insertion position")}<select disabled={busy || disabled || !document} value={draft.position} onChange={event => setDraft(value => ({ ...value, position: Number(event.target.value) as Note["position"] }))}>
          <option value={0}>{t("After scenario")}</option><option value={1}>{t("In chat")}</option><option value={2}>{t("Before scenario")}</option>
        </select></label>
        <label className="field">{t("Insertion role")}<select disabled={busy || disabled || !document} value={draft.role} onChange={event => setDraft(value => ({ ...value, role: Number(event.target.value) as Note["role"] }))}>
          <option value={0}>{t("System")}</option><option value={1}>{t("User")}</option><option value={2}>{t("Assistant")}</option>
        </select></label>
      </div>
      <p className="resource-help">{t("A frequency of 0 disables insertion. If a save response is lost, reload the note and inspect it; the save is never retried automatically.")}</p>
      {error && <p className="resource-warning" role="alert">{error}</p>}
      {message && <p className="resource-help" role="status">{message}</p>}
      <div className="resource-actions"><span>{document ? `${t("Revision")}: ${document.revision}` : t("Loading Author's Note…")}</span><button type="button" className="primary-btn" disabled={busy || disabled || !document || JSON.stringify(document.value) === JSON.stringify(draft)} onClick={() => void save()}>{busy ? t("Saving…") : t("Save note")}</button></div>
    </>}
  </section>;
}
