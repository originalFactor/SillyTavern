"use client";

import { useI18n } from "@/lib/i18n";

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { flushSync } from "react-dom";
import type { NativeDisplayCommand } from "@/lib/tavern-helper-display";
import { createApiClient } from "@/lib/api";
import { base64File, cardField, downloadFile, enabled, encode, jsonFile, messageOf, objectJson, pretty, type Capabilities, type Data, type Target } from "@/lib/workspace";
import { Notice, useDraftGuard, type NoticeError } from "./document-editor";
import { JsonEditor } from "./json-editor";

export type LibraryKind = "characters" | "personas" | "world-info" | "groups";
const CONFIG = {
  characters: { title: "Characters", field: "raw", empty: { name: "New character", description: "", personality: "", scenario: "", first_mes: "Hello, {{user}}!", mes_example: "" }, limit: 1_048_576 },
  personas: { title: "Personas", field: "persona", empty: { name: "New persona", description: "", title: "", position: 0, depth: 2, role: 0, lorebook: "" }, limit: 65_536 * 4 },
  "world-info": { title: "World Info books", field: "book", empty: { entries: {} }, limit: 4_194_304 },
  groups: { title: "Groups", field: "group", empty: { name: "New group", members: [], disabled_members: [], chats: [], activation_strategy: 0, generation_mode: 0 }, limit: 1_048_576 },
};

function LibraryFields({ kind, value, change, characters, capabilities, disabled }: { kind: LibraryKind; value: Data; change: (next: Data) => void; characters: Data[]; capabilities: Capabilities; disabled: boolean }) {
  const { t } = useI18n();
  if ((kind === "groups" && (!Array.isArray(value.members) || (value.disabled_members !== undefined && !Array.isArray(value.disabled_members)))) || (kind === "world-info" && (!value.entries || typeof value.entries !== "object" || Array.isArray(value.entries) || Object.values(value.entries).some((entry: any) => !entry || typeof entry !== "object" || (entry.key !== undefined && !Array.isArray(entry.key)))))) return <p className="resource-warning">{t("Repair this resource’s structure in Advanced JSON to use the field editor.")}</p>;
  const fields = (keys: string[], source = value, setter = (key: string, text: string) => change({ ...value, [key]: text })) => keys.map(key => <label className="field" key={key}>{t(key)}{["name", "title", "lorebook"].includes(key) ? <input disabled={disabled} value={source[key] ?? ""} onChange={event => setter(key, event.target.value)}/> : <textarea disabled={disabled} className="resource-text" value={source[key] ?? ""} onChange={event => setter(key, event.target.value)}/>}</label>);
  if (kind === "characters") return <div className="resource-fields">{fields(["name", "description", "personality", "scenario", "first_mes", "mes_example"], value.data ?? value, (key, text) => change(cardField(value, key, text)))}</div>;
  if (kind === "personas") return <div className="resource-fields">{fields(["name", "title", "description", "lorebook"])}<div className="form-grid"><label className="field">{t("Description placement")}<select disabled={disabled} value={value.position ?? 0} onChange={event => change({ ...value, position: Number(event.target.value) })}><option value={0}>{t("In prompt")}</option>{capabilities.features?.personaAuthorNote === true && <><option value={2}>{t("Top of author note")}</option><option value={3}>{t("Bottom of author note")}</option></>}<option value={4}>{t("At depth")}</option><option value={9}>{t("Excluded")}</option></select></label><label className="field">{t("Depth")}<input type="number" min={0} max={10000} disabled={disabled} value={value.depth ?? 2} onChange={event => change({ ...value, depth: Number(event.target.value) })}/></label><label className="field">{t("Role")}<select disabled={disabled} value={value.role ?? 0} onChange={event => change({ ...value, role: Number(event.target.value) })}><option value={0}>{t("System")}</option><option value={1}>{t("User")}</option><option value={2}>{t("Assistant")}</option></select></label></div></div>;
  if (kind === "groups") return <div className="resource-fields">{fields(["name"])}<p className="resource-help">{t("Supported group subset. Members use avatar filenames; full group compatibility remains incomplete.")}</p><fieldset className="member-picker" disabled={disabled}><legend>{t("Members")}</legend>{characters.map(character => <label key={character.id} className="check-field"><input type="checkbox" checked={value.members?.includes(character.avatar) ?? false} onChange={event => { const members = event.target.checked ? [...(value.members ?? []), character.avatar] : (value.members ?? []).filter((member: string) => member !== character.avatar); change({ ...value, members, disabled_members: (value.disabled_members ?? []).filter((member: string) => members.includes(member)) }); }}/>{character.name}</label>)}</fieldset></div>;
  const entries: Data = value.entries ?? {};
  return <div className="world-entries"><p className="resource-help">{t("The field editor shows the first 100 entries. Advanced JSON retains the complete book.")}</p><div className="resource-actions"><h3>{t("Entries")}</h3><button className="secondary-btn" disabled={disabled} onClick={() => { let uid = 0; while (Object.hasOwn(entries, String(uid))) uid++; change({ ...value, entries: { ...entries, [uid]: { uid, key: [], keysecondary: [], comment: "New entry", content: "", constant: false, disable: false, position: 0, order: 100 } } }); }}>{t("Add entry")}</button></div>{Object.entries(entries).slice(0, 100).map(([id, entry]) => { const update = (patch: Data) => change({ ...value, entries: { ...entries, [id]: { ...entry, ...patch } } }); return <details className="prompt-entry" key={id}><summary>{entry.comment || t("Entry {id}", { id })}{entry.disable ? t(" · disabled") : ""}</summary><label className="field">{t("Title")}<input disabled={disabled} value={entry.comment ?? ""} onChange={event => update({ comment: event.target.value })}/></label><label className="field">{t("Primary keys (one per line)")}<textarea className="resource-text" disabled={disabled} value={(entry.key ?? []).join("\n")} onChange={event => update({ key: event.target.value.split("\n") })}/></label><label className="field">{t("Content")}<textarea className="resource-text" disabled={disabled} value={entry.content ?? ""} onChange={event => update({ content: event.target.value })}/></label><label className="check-field"><input type="checkbox" disabled={disabled} checked={entry.constant === true} onChange={event => update({ constant: event.target.checked })}/>{t("Always active")}</label><label className="check-field"><input type="checkbox" disabled={disabled} checked={entry.disable === true} onChange={event => update({ disable: event.target.checked })}/>{t("Disabled")}</label><button className="secondary-btn" disabled={disabled} onClick={() => { const next = { ...entries }; delete next[id]; change({ ...value, entries: next }); }}>{t("Remove entry from draft")}</button></details>; })}</div>;
}

type Book = { name: string; revision: string; book: Data };
export type WorldEditorReload = (editor: NonNullable<NativeDisplayCommand["editor"]>, signal: AbortSignal, assertCurrent: () => void) => Promise<boolean>;

// The display can select an existing book, never edit it. Only local controls can save a draft.
export function ConversationWorldEditor({ capabilities, onDirtyChange, ref }: { capabilities: Capabilities; onDirtyChange: (dirty: boolean) => void; ref: Ref<WorldEditorReload> }) {
  const { t } = useI18n();
  const [api] = useState(createApiClient);
  const panel = useRef<HTMLDetailsElement>(null);
  const [snapshot, setSnapshot] = useState<{ file: Book; baseline: string } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<NoticeError>("");
  const dirty = !!snapshot && text !== snapshot.baseline;
  const discard = useDraftGuard(dirty, onDirtyChange);
  const limit = CONFIG["world-info"].limit;
  const apply = (file: Book) => {
    const baseline = pretty(file.book);
    setSnapshot({ file, baseline }); setText(baseline); setError("");
  };
  useImperativeHandle(ref, () => {
    return async ({ file, loadIfNotSelected }, owner, check) => {
      if (busy || dirty || (!loadIfNotSelected && snapshot?.file.name !== file)) return false;
      const signal = AbortSignal.any([owner, AbortSignal.timeout(6500)]);
      const guard = () => {
        check(); signal.throwIfAborted();
        return !document.querySelector("dialog[open]");
      };
      if (!guard()) return false;
      const catalog = await api<{ books: { name: string }[] }>("/world-info", { signal });
      if (!guard() || !catalog.books.some(book => book.name === file)) return false;
      const next = await api<Book>(`/world-info/${encode(file)}`, { signal });
      if (!guard() || next.name !== file || !next.revision) return false;
      flushSync(() => apply(next));
      if (!panel.current?.isConnected) throw Error("The World Info editor is unavailable.");
      panel.current.open = true;
      return true;
    };
  }, [api, busy, dirty, snapshot]);
  const value = useMemo(() => {
    if (!text) return null;
    try { return objectJson(text, limit); } catch { return null; }
  }, [text, limit]);
  if (!snapshot) return null;
  const { file } = snapshot;
  const save = async () => {
    if (!value || !dirty || busy) return;
    setBusy(true); setError("");
    try {
      const body = { book: value, expectedRevision: file.revision };
      apply(await api<Book>(`/world-info/${encode(file.name)}`, { method: "PUT", body: JSON.stringify(body) }));
    } catch (e) { setError({ detail: messageOf(e), hint: "Draft retained. Inspect state before retrying a mutation." }); }
    finally { setBusy(false); }
  };
  return <details className="preview-panel world-editor" ref={panel}>
    <summary>{t("World Info books")} · {file.name}{dirty && ` · ${t("Unsaved draft")}`}</summary>
    <Notice error={error}/>
    {value && <LibraryFields kind="world-info" value={value} change={next => setText(pretty(next))} characters={[]} capabilities={capabilities} disabled={busy}/>}
    <details className="advanced-json"><summary>{t("All fields / advanced JSON")}</summary><JsonEditor text={text} onChange={setText} disabled={busy} label={file.name}/></details>
    <div className="resource-actions">
      <button className="secondary-btn" disabled={busy} onClick={() => { if (discard()) { setSnapshot(null); setText(""); } }}>{t("Close book")}</button>
      <button className="primary-btn" disabled={busy || !dirty || !value} onClick={() => void save()}>{t("Save")}</button>
    </div>
  </details>;
}

export function ResourceLibrary({ kind, capabilities, onDirtyChange, onChanged, onOpenChats }: { kind: LibraryKind; capabilities: Capabilities; onDirtyChange: (dirty: boolean) => void; onChanged: () => void; onOpenChats: (target: Target) => void }) {
  const { t } = useI18n();
  const [api] = useState(createApiClient);
  const config = CONFIG[kind], path = `/${kind}`;
  const [catalog, setCatalog] = useState<Data | Data[]>([]), [entries, setEntries] = useState<Data[]>([]), [characters, setCharacters] = useState<Data[]>([]);
  const [document, setDocument] = useState<Data | null>(null), [id, setId] = useState("");
  const [text, setText] = useState(pretty(config.empty)), [baseline, setBaseline] = useState({ id: "", text: pretty(config.empty) });
  const [busy, setBusy] = useState(false), [error, setError] = useState<NoticeError>(""), [message, setMessage] = useState("");
  const [deleteChats, setDeleteChats] = useState(false), [format, setFormat] = useState("json");
  const [imported, setImported] = useState<{ dataBase64: string; format: string; fileName: string } | null>(null);
  const input = useRef<HTMLInputElement>(null), avatarInput = useRef<HTMLInputElement>(null);
  const dirty = text !== baseline.text || id !== baseline.id || imported !== null, discard = useDraftGuard(dirty, onDirtyChange);
  const supported = (action: string) => kind === "characters" ? enabled(capabilities, "resources", `character${action}`) : kind === "groups" ? enabled(capabilities, "resources", "groupManagement") : enabled(capabilities, "resources", kind === "personas" ? "personas" : "worldInfoManagement");
  const apply = (next: Data | null) => { const name = String(next?.id ?? next?.name ?? ""), value = next ? next[config.field] : config.empty, json = pretty(value); setDocument(next); setId(name); setText(json); setBaseline({ id: name, text: json }); setImported(null); setDeleteChats(false); };
  const readCatalog = async (signal?: AbortSignal) => {
    const next = await api<Data | Data[]>(path, { signal });
    if (signal?.aborted) return;
    setCatalog(next); setEntries(Array.isArray(next) ? next : next.personas ?? next.books ?? []);
    return next;
  };
  useEffect(() => {
    const controller = new AbortController(); setBusy(true);
    Promise.all([readCatalog(controller.signal), kind === "groups" ? api<Data[]>("/characters", { signal: controller.signal }).then(setCharacters) : Promise.resolve()]).catch(e => { if (!controller.signal.aborted) setError(messageOf(e)); }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  const run = async (action: () => Promise<void>) => { setBusy(true); setError(""); setMessage(""); try { await action(); } catch (e) { setError({ detail: messageOf(e), hint: "Draft retained. Inspect state before retrying a mutation." }); } finally { setBusy(false); } };
  const open = async (entry: Data) => {
    if (!discard()) return;
    await run(async () => { if (kind === "personas") apply({ id: entry.id, revision: (catalog as Data).revision, persona: entry }); else apply(await api<Data>(`${path}/${encode(entry.id ?? entry.name)}`)); });
  };
  const save = () => run(async () => {
    if (!id.trim()) throw new Error("Enter a stable resource ID/name.");
    let next: Data;
    if (imported) next = await api<Data>("/characters/import", { method: "POST", body: JSON.stringify({ characterId: id, format: imported.format, dataBase64: imported.dataBase64 }) });
    else {
      const value = objectJson(text, config.limit), replacing = document && (document.id ?? document.name) === id;
      const expectedRevision = replacing ? document.revision : undefined;
      let body: Data, method: string, destination: string;
      if (kind === "personas") { if (!replacing && entries.some(entry => entry.id === id)) throw new Error("Open the existing persona before replacing it."); const { id: _id, ...persona } = value; body = { ...persona, expectedRevision: replacing ? document.revision : (catalog as Data).revision }; method = "PUT"; destination = `${path}/${encode(id)}`; }
      else if (kind === "world-info") { body = { book: value, ...(expectedRevision ? { expectedRevision } : {}) }; method = "PUT"; destination = `${path}/${encode(id)}`; }
      else { body = { [kind === "characters" ? "card" : "group"]: value, ...(replacing ? { expectedRevision } : { [kind === "characters" ? "characterId" : "groupId"]: id }) }; method = replacing ? "PUT" : "POST"; destination = replacing ? `${path}/${encode(id)}` : path; }
      next = await api<Data>(destination, { method, body: JSON.stringify(body) });
    }
    if (kind === "personas") { setCatalog(next); setEntries(next.personas); apply({ id, revision: next.revision, persona: next.personas.find((row: Data) => row.id === id) }); }
    else apply(next);
    setMessage("Saved. Imports never authorize regex execution."); onChanged();
    try { await readCatalog(); } catch (e) { setError({ detail: messageOf(e), hint: "Saved, but catalog refresh failed." }); }
  });
  const remove = () => run(async () => {
    if (!document || dirty) return;
    if (!window.confirm(t("Delete {id}{chats}? This cannot be undone.", { id, chats: deleteChats ? t(" and its associated chats") : "" }))) return;
    await api(`${path}/${encode(id)}?expectedRevision=${encode(document.revision)}${deleteChats ? "&deleteChats=true" : ""}`, { method: "DELETE" }); apply(null); onChanged(); await readCatalog(); setMessage("Deleted.");
  });
  let value: Data | null = null; try { value = objectJson(text, config.limit); } catch { /* JSON draft stays editable. */ }
  const selectPersona = () => run(async () => { const next = await api<Data>(`/personas/${encode(id)}/select`, { method: "POST", body: JSON.stringify({ expectedRevision: document?.revision }) }); setCatalog(next); setEntries(next.personas); apply({ id, revision: next.revision, persona: next.personas.find((row: Data) => row.id === id) }); setMessage("Persona selected."); });
  return <div className="settings-page resource-page"><div className="settings-heading"><div><div className="heading-kicker">{t("LIBRARY")}</div><h1>{t(config.title)}</h1><p>{kind === "characters" ? t("Preserve V1/V2/V3 card schemas, opaque fields and inspected PNG revisions.") : kind === "personas" ? t("Persona descriptors and placements use an independent settings revision.") : kind === "groups" ? t("Supported V1 group resources; full upstream compatibility remains incomplete.") : t("Native SillyTavern books, with independent file revisions and safe reference checks.")}</p></div></div><Notice error={error} message={message}/><div className="resource-actions"><button className="secondary-btn" disabled={busy} onClick={() => { if (discard()) void run(async () => { await readCatalog(); apply(null); }); }}>{t("Reload catalog")}</button><button className="primary-btn" disabled={busy || !supported("Create")} onClick={() => { if (discard()) { apply(null); setMessage(""); setError(""); } }}>{t("New")}</button>{kind !== "personas" && <button className="secondary-btn" disabled={busy || (kind === "characters" && !supported("Import"))} onClick={() => input.current?.click()}>{kind === "characters" ? t("Import card") : t("Import JSON")}</button>}</div><div className="preset-layout">
    <aside className="settings-card preset-list"><h2>{t(config.title)}</h2><div className="preset-list-items">{entries.map(entry => <button disabled={busy || entry.invalid} className={`preset-item ${id === (entry.id ?? entry.name) ? "selected" : ""}`} key={entry.id ?? entry.name} onClick={() => void open(entry)}><span>{entry.group?.name ?? entry.name ?? entry.id}</span><small>{entry.id ?? ""}{kind === "personas" && (catalog as Data).selectedId === entry.id ? t(" · Selected") : ""}{entry.invalid ? ` · ${entry.detail}` : ""}</small></button>)}{!entries.length && <p>{busy ? t("Loading…") : t("No resources yet.")}</p>}</div>{!Array.isArray(catalog) && catalog.warnings?.map((warning: Data) => <p className="resource-warning" key={warning.name}>{warning.name}: {warning.message}</p>)}</aside>
    <section className="settings-card"><label className="field">{kind === "personas" ? t("Persona ID (new IDs end in .png)") : t("Stable ID / name")}<input disabled={busy || (kind === "personas" && document !== null)} value={id} onChange={event => setId(event.target.value)} placeholder={kind === "personas" ? "my-persona.png" : "my-resource"}/></label><p className="resource-help">{document ? t("Changing the ID creates a new resource; it never renames an existing one.") : t("Choose a new ID. Existing resources must be opened before replacement.")}</p>{imported ? <div className="resource-warning">{t("Staged {file}. Press Import card to create it under the ID above. It will not replace an existing card.", { file: imported.fileName })}</div> : <>{value && <LibraryFields kind={kind} value={value} change={next => setText(pretty(next))} characters={characters} capabilities={capabilities} disabled={busy || !supported("Edit")}/>}<details className="advanced-json"><summary>{t("All fields / advanced JSON")}</summary><JsonEditor text={text} onChange={setText} disabled={busy || !supported("Edit")} label={t("Resource")}/></details></>}
      {document && !dirty && <div className="resource-actions">{(kind === "characters" || kind === "groups") && <button className="secondary-btn" onClick={() => onOpenChats({ id, kind: kind === "groups" ? "group" : "character", name: kind === "groups" ? document.group.name : document.name, members: document.group?.members })}>{t("Open chats")}</button>}{kind === "personas" && <button className="secondary-btn" disabled={busy} onClick={() => void selectPersona()}>{t("Select persona")}</button>}{kind !== "personas" && kind !== "groups" && <><label className="field">{t("Export format")}<select value={format} onChange={event => setFormat(event.target.value)}><option value="json">JSON</option>{kind === "characters" && <><option value="png">PNG</option><option value="charx">CHARX</option></>}</select></label><button className="secondary-btn" disabled={busy || (kind === "characters" && !supported("Export"))} onClick={() => void run(async () => downloadFile(await api(`${path}/${encode(id)}/export?format=${format}`)))}>{t("Export")}</button></>}{kind === "characters" && supported("Avatar") && <button className="secondary-btn" disabled={busy} onClick={() => avatarInput.current?.click()}>{t("Replace PNG avatar")}</button>}</div>}
      {document && (kind === "characters" || kind === "groups") && <label className="check-field resource-warning"><input type="checkbox" checked={deleteChats} disabled={busy} onChange={event => setDeleteChats(event.target.checked)}/>{t("Also delete associated chats when deleting this resource.")}</label>}
      <div className="settings-card-foot"><span>{dirty ? t("Unsaved draft") : t("Inspected revision")}</span><div className="resource-actions"><button className="secondary-btn danger-button" disabled={busy || !document || dirty || !supported("Delete")} onClick={() => void remove()}>{t("Delete")}</button><button className="primary-btn" disabled={busy || !id.trim() || (!dirty && document !== null) || !supported(document ? "Edit" : "Create")} onClick={() => void save()}>{busy ? t("Working…") : imported ? t("Import card") : t("Save")}</button></div></div>
    </section></div>
    <input hidden ref={input} type="file" accept={kind === "characters" ? ".json,.png,.apng,.charx" : ".json"} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file) return; void run(async () => { if (!discard()) return; if (kind === "characters") { const extension = file.name.split(".").pop()?.toLowerCase(), format = extension === "apng" ? "png" : extension; if (!["json", "png", "charx"].includes(format ?? "")) throw new Error("Use JSON, PNG/APNG or CHARX."); const dataBase64 = await base64File(file, format === "json" ? config.limit : format === "charx" ? 7_340_032 : 4_194_304); apply(null); setId(file.name.replace(/\.[^.]+$/, "")); setImported({ format: format!, dataBase64, fileName: file.name }); } else { const next = await jsonFile(file, config.limit); setText(pretty(next)); setId(file.name.replace(/\.json$/i, "")); } setMessage("Import staged. Review before saving. Nothing has been applied."); }); }}/>
    <input hidden ref={avatarInput} type="file" accept=".png,.apng,image/png" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (!file || !document || !window.confirm(t("Replace the inspected character's avatar while preserving its card metadata?"))) return; void run(async () => { const dataBase64 = await base64File(file, 4_194_304); const next = await api<Data>(`/characters/${encode(id)}/avatar`, { method: "PUT", body: JSON.stringify({ expectedRevision: document.revision, dataBase64 }) }); apply(next); setMessage("Avatar replaced; card metadata preserved."); onChanged(); }); }}/>
  </div>;
}
