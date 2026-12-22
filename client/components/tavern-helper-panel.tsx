"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, createApiClient, getList, type ApiRequestInit, type Character } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { PresetCatalog } from "@/lib/presets";
import { RuntimeScriptSlash } from "./tavern-helper-slash";
import { ScriptTransferDialog, type ScriptTransferRequest } from "./tavern-helper-script-transfer";
import { TavernHelperBuiltinDialog } from "./tavern-helper-builtins";
import { TavernHelperBrowserHost } from './tavern-helper-browser-host';
import { TavernHelperQuickReplyAutomation } from './tavern-helper-quick-reply-automation';
import { TavernHelperQuickReplySettings } from './tavern-helper-quick-reply-settings';
import {
  appendTavernHelperScriptTrees,
  assertTavernHelperMigrationResponse as assertMigrationResponse,
  assertTavernHelperRuntimeStatus as assertRuntimeStatus,
  assertTavernHelperSnapshot as assertSnapshot,
  clearTavernHelperScriptLogs,
  exportTavernHelperScriptTrees,
  isRecord,
  loadTavernHelperScriptLogs,
  parseTavernHelperData as parseData,
  parseTavernHelperScriptImport,
  replaceTavernHelperScriptTrees,
  tavernHelperScriptTrees,
  validateTavernHelperVariables,
  type TavernHelperMigrationBody as MigrationBody,
  type TavernHelperMigrationResponse as MigrationResponse,
  type TavernHelperRuntimeSelection,
  type TavernHelperRuntimeStatus as RuntimeStatus,
  type TavernHelperSaveBody as SaveBody,
  type TavernHelperScope as HelperScope,
  type TavernHelperScriptLogs,
  type TavernHelperScriptTree as ScriptTree,
  type TavernHelperSnapshot as HelperSnapshot,
  type TavernHelperTarget as HelperTarget,
} from "@/lib/tavern-helper";

type Props = { onDirtyChange?: (dirty: boolean) => void };
type RuntimeGroup = { id: string; name: string };

const MAX_IMPORT_BYTES = 7 * 1024 * 1024;


function targetFor(scope: HelperScope, presetName: string, characterId: string): HelperTarget | null {
  if (scope === "global") return { scope };
  if (scope === "preset") return presetName ? { scope, presetName } : null;
  return characterId ? { scope, characterId } : null;
}

function targetUrl(target: HelperTarget): string {
  const query = new URLSearchParams({ scope: target.scope });
  if (target.scope === "preset") query.set("presetName", target.presetName);
  if (target.scope === "character") query.set("characterId", target.characterId);
  return `/tavern-helper?${query.toString()}`;
}

function downloadText(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const EMPTY_OBJECT: Record<string, unknown> = {};

function formatObject(value: Record<string, unknown>): string {
  const formatted = JSON.stringify(value, null, 2);
  if (formatted === undefined) throw new Error("The variable object cannot be serialized as JSON.");
  return formatted;
}

type JsonFieldProps = {
  label: string;
  value: unknown;
  disabled: boolean;
  onChange: (value: Record<string, unknown>) => void;
  onValidity: (label: string, valid: boolean) => void;
  expandable?: boolean;
};

function ScriptFieldDialog({ label, initialText, json = false, onConfirm, onClose }: {
  label: string; initialText: string; json?: boolean; onConfirm(text: string): void; onClose(): void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(initialText);
  const error = useMemo(() => {
    if (!json) return "";
    try { parseData(text); return ""; }
    catch (cause) { return cause instanceof Error ? cause.message : "Invalid JSON."; }
  }, [json, text]);
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    input.current?.focus();
    return () => node?.close();
  }, []);
  return <dialog ref={dialog} className="native-display-popup native-display-result-dialog native-display-popup-wide helper-field-dialog" aria-labelledby="helper-field-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="helper-field-title">{t(label)}</h2>
    <p className="resource-help">{t("Confirm applies only to this draft. Save changes separately to store it.")}</p>
    <div className="native-display-popup-content">
      <textarea ref={input} className="resource-json" aria-label={t("Expanded {field}", { field: t(label) })} aria-invalid={Boolean(error)} aria-describedby={error ? "helper-field-error" : undefined}
        spellCheck={false} autoCapitalize="off" autoCorrect="off" value={text} onChange={event => setText(event.target.value)}/>
      {error && <p id="helper-field-error" className="resource-warning" role="alert">{t(error)}</p>}
    </div>
    <div className="native-display-popup-actions">
      <button type="button" className="secondary-btn" onClick={onClose}>{t("Cancel")}</button>
      <button type="button" className="primary-btn" disabled={Boolean(error)} onClick={() => { onConfirm(text); onClose(); }}>{t("Confirm edits")}</button>
    </div>
  </dialog>;
}

function ScriptTextField({ label, value, disabled, onChange }: { label: string; value: string; disabled: boolean; onChange(text: string): void }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  return <>
    <label className="field">{t(label)}<textarea aria-label={t(label)} className={label === "Script content" ? "resource-json" : "resource-text"} spellCheck={false} disabled={disabled} value={value} onChange={event => onChange(event.target.value)}/></label>
    <button type="button" className="secondary-btn" disabled={disabled} aria-label={t("Expand {field}", { field: t(label) })} onClick={() => setExpanded(true)}>{t("Expand editor")}</button>
    {expanded && <ScriptFieldDialog label={label} initialText={value} onConfirm={onChange} onClose={() => setExpanded(false)}/>}
  </>;
}

function JsonObjectField({ label, value, disabled, onChange, onValidity, expandable = false }: JsonFieldProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(() => JSON.stringify(value ?? {}, null, 2));
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const published = useRef(value);
  const canonical = JSON.stringify(value ?? {});
  useEffect(() => {
    if (canonical !== JSON.stringify(published.current ?? {})) {
      published.current = value;
      setDraft(JSON.stringify(value ?? {}, null, 2));
      setError("");
      onValidity(label, true);
    }
  }, [canonical, label, onValidity, value]);
  useEffect(() => () => onValidity(label, true), [label, onValidity]);
  const change = (next: string) => {
    setDraft(next);
    try {
      const data = parseData(next);
      published.current = data;
      setError("");
      onValidity(label, true);
      onChange(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Invalid JSON.");
      onValidity(label, false);
    }
  };
  return <>
    <label className="field">{t(label)}
      <textarea className="resource-json helper-object-json" aria-label={t(label)} aria-invalid={Boolean(error)}
        disabled={disabled} spellCheck={false} value={draft} onChange={event => change(event.target.value)}/>
      {error && <span className="resource-warning" role="alert">{error}</span>}
    </label>
    {expandable && <button type="button" className="secondary-btn" disabled={disabled} aria-label={t("Expand {field}", { field: t(label) })} onClick={() => setExpanded(true)}>{t("Expand editor")}</button>}
    {expanded && <ScriptFieldDialog label={label} initialText={draft} json onConfirm={change} onClose={() => setExpanded(false)}/>}
  </>;
}

function ScriptEditor({ node, disabled, onChange, onValidity }: {
  node: ScriptTree; disabled: boolean; onChange: (next: ScriptTree) => void;
  onValidity: JsonFieldProps["onValidity"];
}) {
  const { t } = useI18n();
  const button = isRecord(node.button) ? node.button : EMPTY_OBJECT;
  const buttons = Array.isArray(button.buttons) ? button.buttons : [];
  const exportWith = isRecord(node.export_with) ? node.export_with : EMPTY_OBJECT;
  const updateButton = (index: number, patch: Record<string, unknown>) => onChange({ ...node, button: {
    ...button, buttons: buttons.map((entry: unknown, position: number) => position === index ? { ...(isRecord(entry) ? entry : {}), ...patch } : entry),
  } });
  const moveButton = (index: number, offset: -1 | 1) => {
    const reordered = buttons.slice();
    [reordered[index], reordered[index + offset]] = [reordered[index + offset], reordered[index]];
    onChange({ ...node, button: { ...button, buttons: reordered } });
  };
  return <fieldset className="helper-node-editor" disabled={disabled}>
    <legend>{t(node.type === "folder" ? "Folder editor" : "Script editor")}</legend>
    <p className="resource-help">{t("ID")}: <code>{typeof node.id === "string" ? node.id : t("Not assigned")}</code></p>
    <label className="field">{t("Name")}<input aria-label={t("Script or folder name")} aria-invalid={typeof node.name !== "string" || node.name.length === 0} value={typeof node.name === "string" ? node.name : ""} onChange={event => onChange({ ...node, name: event.target.value })}/></label>
    <label className="check-field"><input type="checkbox" checked={node.enabled === true} onChange={event => onChange({ ...node, enabled: event.target.checked })}/>{t("Enabled")}</label>
    {node.type === "folder" ? <div className="form-grid">
      <label className="field">{t("Folder icon")}<input value={typeof node.icon === "string" ? node.icon : ""} onChange={event => onChange({ ...node, icon: event.target.value })}/></label>
      <label className="field">{t("Folder color")}<input value={typeof node.color === "string" ? node.color : ""} onChange={event => onChange({ ...node, color: event.target.value })}/></label>
      <p className="resource-help">{t("A disabled folder prevents its scripts from running. Folders cannot contain other folders.")}</p>
    </div> : <>
      <ScriptTextField label="Script content" value={typeof node.content === "string" ? node.content : ""} disabled={disabled} onChange={content => onChange({ ...node, content })}/>
      <ScriptTextField label="Script information" value={typeof node.info === "string" ? node.info : ""} disabled={disabled} onChange={info => onChange({ ...node, info })}/>
      <JsonObjectField label="Script data JSON" value={node.data ?? EMPTY_OBJECT} disabled={disabled} onChange={data => onChange({ ...node, data })} onValidity={onValidity} expandable/>
      <h3>{t("Script buttons")}</h3>
      <label className="check-field"><input type="checkbox" checked={button.enabled !== false} onChange={event => onChange({ ...node, button: { ...button, enabled: event.target.checked } })}/>{t("Show script buttons")}</label>
      {buttons.map((entry: unknown, index: number) => isRecord(entry) ? <div className="helper-button-row" key={index}>
        <label className="field">{t("Button name")}<input aria-label={`${t("Button name")} ${index + 1}`} value={typeof entry.name === "string" ? entry.name : ""} onChange={event => updateButton(index, { name: event.target.value })}/></label>
        <label className="check-field"><input aria-label={`${t("Button visible")} ${index + 1}`} type="checkbox" checked={entry.visible === true} onChange={event => updateButton(index, { visible: event.target.checked })}/>{t("Visible")}</label>
        <button type="button" className="secondary-btn" aria-label={`${t("Move button up")} ${index + 1}`} disabled={index === 0} onClick={() => moveButton(index, -1)}>{t("Move up")}</button>
        <button type="button" className="secondary-btn" aria-label={`${t("Move button down")} ${index + 1}`} disabled={index === buttons.length - 1} onClick={() => moveButton(index, 1)}>{t("Move down")}</button>
        <button type="button" className="secondary-btn" aria-label={`${t("Remove button")} ${index + 1}`} onClick={() => onChange({ ...node, button: { ...button, buttons: buttons.filter((_: unknown, position: number) => position !== index) } })}>{t("Remove button")}</button>
      </div> : <p className="resource-warning" key={index}>{t("Invalid button entry. Repair it in the advanced JSON view.")}</p>)}
      <button type="button" className="secondary-btn" onClick={() => onChange({ ...node, button: { ...button, buttons: [...buttons, { name: "New button", visible: true }] } })}>{t("Add button")}</button>
      <h3>{t("Script export options")}</h3>
      <label className="check-field"><input type="checkbox" checked={exportWith.data !== false} onChange={event => onChange({ ...node, export_with: { ...exportWith, data: event.target.checked } })}/>{t("Include script data in script export")}</label>
      <label className="check-field"><input type="checkbox" checked={exportWith.button !== false} onChange={event => onChange({ ...node, export_with: { ...exportWith, button: event.target.checked } })}/>{t("Include buttons in script export")}</label>
    </>}
  </fieldset>;
}

type ScriptExportRequest = { trees: ScriptTree[]; fileName: string };

function scriptExportItems(trees: ScriptTree[]) {
  return trees.flatMap((tree, index) => tree.type === "folder"
    ? (tree.scripts ?? []).map((script, child) => ({ tree: script, path: `${index}.${child}`, folder: helperTreeLabel(tree) }))
    : [{ tree, path: String(index), folder: "" }]);
}

function hasScriptExportData(tree: ScriptTree) {
  return isRecord(tree.data) && Object.keys(tree.data).length > 0;
}

function hasScriptExportButtons(tree: ScriptTree) {
  return isRecord(tree.button) && Array.isArray(tree.button.buttons) && tree.button.buttons.length > 0;
}

function ScriptExportDialog({ request, onClose }: { request: ScriptExportRequest; onClose(): void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [trees, setTrees] = useState<ScriptTree[]>(() => request.trees.map(tree => tree.type === "script"
    ? { ...tree, export_with: { ...(isRecord(tree.export_with) ? tree.export_with : {}), data: true, button: true } }
    : tree));
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    cancel.current?.focus();
    return () => node?.close();
  }, []);
  const choose = (path: string, tree: ScriptTree, key: "data" | "button", value: boolean) => {
    setTrees(current => updateTreeAtPath(current, path, { ...tree, export_with: {
      ...(isRecord(tree.export_with) ? tree.export_with : {}), [key]: value,
    } }));
  };
  const download = () => {
    const exported = exportTavernHelperScriptTrees(trees);
    downloadText(JSON.stringify(exported.length === 1 ? exported[0] : exported, null, 2), request.fileName);
    onClose();
  };
  return <dialog ref={dialog} className="native-display-popup native-display-result-dialog" aria-labelledby="helper-export-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="helper-export-title">{t("Script export options")}</h2>
    <div className="native-display-popup-content">
      <p>{t("Choose what to include in the downloaded file. Saved settings and the current draft are unchanged.")}</p>
      {scriptExportItems(trees).map(({ tree, path, folder }) => {
        const options = isRecord(tree.export_with) ? tree.export_with : {};
        return <fieldset key={path}>
          <legend>{folder ? `${folder} / ` : ""}{helperTreeLabel(tree)}</legend>
          {hasScriptExportData(tree) && <label className="check-field"><input type="checkbox" aria-label={`${t("Include script data")} ${path}`} checked={options.data !== false} onChange={event => choose(path, tree, "data", event.target.checked)}/>{t("Include script data")}</label>}
          {hasScriptExportButtons(tree) && <label className="check-field"><input type="checkbox" aria-label={`${t("Include script buttons")} ${path}`} checked={options.button !== false} onChange={event => choose(path, tree, "button", event.target.checked)}/>{t("Include script buttons")}</label>}
          {!hasScriptExportData(tree) && !hasScriptExportButtons(tree) && <p>{t("This script has no data or buttons to exclude.")}</p>}
        </fieldset>;
      })}
    </div>
    <div className="native-display-popup-actions">
      <button ref={cancel} autoFocus type="button" className="secondary-btn" onClick={onClose}>{t("Cancel export")}</button>
      <button type="button" className="primary-btn" onClick={download}>{t("Download scripts")}</button>
    </div>
  </dialog>;
}

function treeAtPath(trees: ScriptTree[], path: string): ScriptTree | undefined {
  const parts = path.split(".").map(Number);
  let current = trees[parts[0]];
  for (const index of parts.slice(1)) {
    if (!current || current.type !== "folder" || !Array.isArray(current.scripts)) return undefined;
    current = current.scripts[index];
  }
  return current;
}

function updateTreeAtPath(trees: ScriptTree[], path: string, next: ScriptTree): ScriptTree[] {
  const parts = path.split(".").map(Number);
  const [index, ...rest] = parts;
  if (rest.length === 0) return trees.map((tree, position) => position === index ? next : tree);
  return trees.map((tree, position) => position === index && tree.type === "folder"
    ? { ...tree, scripts: updateTreeAtPath(tree.scripts ?? [], rest.join("."), next) }
    : tree);
}

function removeTreeAtPath(trees: ScriptTree[], path: string): ScriptTree[] {
  const parts = path.split(".").map(Number);
  const [index, ...rest] = parts;
  if (rest.length === 0) return trees.filter((_, position) => position !== index);
  return trees.map((tree, position) => position === index && tree.type === "folder"
    ? { ...tree, scripts: removeTreeAtPath(tree.scripts ?? [], rest.join(".")) }
    : tree);
}

function helperTreeLabel(tree: ScriptTree) {
  return typeof tree.name === "string" && tree.name ? tree.name : typeof tree.id === "string" ? tree.id : "Unnamed";
}

function ScriptTreeList({ trees, parentPath = "", selectedPath, disabled, onSelect, onToggle }: {
  trees: ScriptTree[]; parentPath?: string; selectedPath: string; disabled: boolean;
  onSelect: (path: string) => void; onToggle: (path: string, tree: ScriptTree) => void;
}) {
  const { t } = useI18n();
  return <ul className="helper-tree">{trees.map((tree, index) => {
    const path = parentPath ? `${parentPath}.${index}` : String(index);
    return <li key={path}>
      <div className="helper-tree-row">
        <button type="button" className={`preset-item ${selectedPath === path ? "selected" : ""}`} aria-pressed={selectedPath === path} disabled={disabled} onClick={() => onSelect(path)}>
          <span>{tree.type === "folder" ? "▸" : "⌘"} {helperTreeLabel(tree)}</span>
        </button>
        <label className="check-field"><input aria-label={`${t("Enabled")} ${helperTreeLabel(tree)}`} type="checkbox" checked={tree.enabled === true} disabled={disabled} onChange={event => onToggle(path, { ...tree, enabled: event.target.checked })}/>{t("Enabled")}</label>
      </div>
      {tree.type === "folder" && <ScriptTreeList trees={tree.scripts ?? []} parentPath={path} selectedPath={selectedPath} disabled={disabled} onSelect={onSelect} onToggle={onToggle}/>}
    </li>;
  })}</ul>;
}

type ScriptLogApi = <T>(path: string, init?: ApiRequestInit) => Promise<T>;

function RuntimeScriptLogs({ api, scriptKey, refreshKey, disabled }: {
  api: ScriptLogApi;
  scriptKey: string;
  refreshKey: number;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<TavernHelperScriptLogs | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    setBusy(true);
    setError("");
    setMessage("");
    void loadTavernHelperScriptLogs(api, scriptKey, controller.signal)
      .then(value => { if (!controller.signal.aborted) setSnapshot(value); })
      .catch(cause => { if (!controller.signal.aborted) { setSnapshot(null); setError(cause instanceof Error ? cause.message : t("Could not load script logs.")); } })
      .finally(() => { if (!controller.signal.aborted) { setBusy(false); if (requestRef.current === controller) requestRef.current = null; } });
    return () => { controller.abort(); if (requestRef.current === controller) requestRef.current = null; };
  }, [api, open, refreshKey, reloadKey, scriptKey, t]);

  useEffect(() => () => requestRef.current?.abort(), []);

  const clearLogs = async () => {
    if (!snapshot || snapshot.logs.length === 0 || busy) return;
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const next = await clearTavernHelperScriptLogs(api, snapshot, controller.signal);
      if (!controller.signal.aborted) { setSnapshot(next); setMessage(t("Logs cleared.")); }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof ApiError && cause.status === 409
        ? t("The script instance changed. Reload logs before clearing them.")
        : cause instanceof Error ? cause.message : t("Could not clear script logs."));
    } finally {
      if (!controller.signal.aborted) { setBusy(false); if (requestRef.current === controller) requestRef.current = null; }
    }
  };

  const visibleLogs = snapshot?.logs.slice(-100) ?? [];
  return <div className="helper-script-log-controls">
    <div className="resource-actions">
      <button type="button" className="secondary-btn" aria-expanded={open} disabled={busy || (!open && disabled)} onClick={() => {
        if (open) requestRef.current?.abort();
        setOpen(value => !value);
      }}>{open ? t("Hide logs") : t("View logs")}</button>
      {open && <>
        <button type="button" className="secondary-btn" disabled={busy || disabled} onClick={() => setReloadKey(value => value + 1)}>{t("Refresh logs")}</button>
        <button type="button" className="secondary-btn" disabled={busy || disabled || !snapshot?.logs.length} onClick={() => void clearLogs()}>{t("Clear logs")}</button>
      </>}
    </div>
    {open && <div className="helper-script-logs" role="region" aria-label={t("Script logs")} aria-busy={busy}>
      {busy && <p className="resource-help" role="status">{t("Loading script logs…")}</p>}
      {error && <p className="resource-warning" role="alert">{error}</p>}
      {message && <p className="resource-help" role="status">{message}</p>}
      {snapshot && snapshot.logs.length > visibleLogs.length && <p className="resource-help">{t("Showing the latest {shown} of {total} log entries.", { shown: visibleLogs.length, total: snapshot.logs.length })}</p>}
      {snapshot && snapshot.logs.length === 0 && <p className="resource-help">{t("No logs are currently retained for this script.")}</p>}
      {visibleLogs.length > 0 && <ol className="helper-log-list">{visibleLogs.map((entry, index) => <li key={`${entry.timestamp}:${index}`}>
        <div className="helper-log-meta"><time dateTime={new Date(entry.timestamp).toISOString()}>{new Date(entry.timestamp).toLocaleString()}</time><span>{entry.iframeName} · {entry.level}</span></div>
        <pre className="safe-pre">{entry.message}</pre>
      </li>)}</ol>}
    </div>}
  </div>;
}

export function TavernHelperPanel({ onDirtyChange }: Props) {
  const { t } = useI18n();
  const [api] = useState(createApiClient);

  const [scope, setScope] = useState<HelperScope>("global");
  const [presetName, setPresetName] = useState("");
  const [characterId, setCharacterId] = useState("");
  const [presetCatalog, setPresetCatalog] = useState<PresetCatalog | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState("");
  const [snapshot, setSnapshot] = useState<HelperSnapshot | null>(null);
  const [text, setText] = useState("");
  const [baselineText, setBaselineText] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const requestRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const scriptImportRef = useRef<HTMLInputElement>(null);
  const [scriptExport, setScriptExport] = useState<ScriptExportRequest | null>(null);
  const [scriptTransfer, setScriptTransfer] = useState<ScriptTransferRequest | null>(null);
  const [builtinOpen, setBuiltinOpen] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeBusyScript, setRuntimeBusyScript] = useState("");
  const [runtimeLogsVersion, setRuntimeLogsVersion] = useState(0);
  const [runtimeError, setRuntimeError] = useState("");
  const [runtimeMessage, setRuntimeMessage] = useState("");
  const [runtimeSelection, setRuntimeSelection] = useState<TavernHelperRuntimeSelection>({});
  const [runtimePresets, setRuntimePresets] = useState<PresetCatalog | null>(null);
  const [runtimeCharacters, setRuntimeCharacters] = useState<Character[]>([]);
  const [runtimeChats, setRuntimeChats] = useState<{ id: string }[]>([]);
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const [runtimeGroups, setRuntimeGroups] = useState<RuntimeGroup[]>([]);
  const [globalVariables, setGlobalVariables] = useState<{ revision: string; variables: Record<string, unknown>; experimental: boolean } | null>(null);
  const [globalVariablesBaseline, setGlobalVariablesBaseline] = useState("");
  const [globalVariablesLoading, setGlobalVariablesLoading] = useState(false);
  const [globalVariablesBusy, setGlobalVariablesBusy] = useState(false);
  const [globalVariablesError, setGlobalVariablesError] = useState("");
  const [globalVariablesLoadId, setGlobalVariablesLoadId] = useState(0);
  const [runtimeInventoryError, setRuntimeInventoryError] = useState("");
  const [scriptPath, setScriptPath] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fieldValidity, setFieldValidity] = useState<Record<string, boolean>>({});
  const [quickReplySettingsDirty, setQuickReplySettingsDirty] = useState(false);
  const globalVariablesRequest = useRef<AbortController | null>(null);
  const currentText = useRef(text);
  currentText.current = text;
  const runtimeTargetValue = runtimeSelection.temporary ? "temporary" : runtimeSelection.characterId ? `character:${runtimeSelection.characterId}` : runtimeSelection.groupId ? `group:${runtimeSelection.groupId}` : "";
  const runtimeSelectionReady = !runtimeSelection.groupId || Boolean(runtimeSelection.chatId);
  const globalVariablesText = globalVariables ? formatObject(globalVariables.variables) : "{}";
  const globalVariablesDirty = scope === "global" && globalVariables !== null && (globalVariablesText !== globalVariablesBaseline || fieldValidity["Global macro variables JSON"] === false);
  const helperFieldInvalid = Object.entries(fieldValidity).some(([label, valid]) => label !== "Global macro variables JSON" && !valid);
  const helperDirty = snapshot !== null && (text !== baselineText || helperFieldInvalid);
  const dirty = helperDirty || globalVariablesDirty || quickReplySettingsDirty;
  const validation = useMemo(() => {
    if (!snapshot) return { data: null, error: "" };
    try { return { data: parseData(text), error: "" }; }
    catch (cause) { return { data: null, error: cause instanceof Error ? cause.message : "Invalid JSON." }; }
  }, [snapshot, text]);
  const treeResult = useMemo(() => {
    if (!validation.data) return { trees: [] as ScriptTree[], error: "" };
    try { return { trees: tavernHelperScriptTrees(validation.data, scope), error: "" }; }
    catch (cause) { return { trees: [] as ScriptTree[], error: cause instanceof Error ? cause.message : "Invalid script trees." }; }
  }, [scope, validation.data]);
  const selectedTree = useMemo(() => treeAtPath(treeResult.trees, scriptPath), [scriptPath, treeResult.trees]);
  const invalidTreeName = useMemo(() => treeResult.trees.some(tree =>
    typeof tree.name !== "string" || tree.name.length === 0 || (tree.type === "folder" && (tree.scripts ?? []).some(script => typeof script.name !== "string" || script.name.length === 0)),
  ), [treeResult.trees]);
  const onFieldValidity = useCallback((label: string, valid: boolean) => setFieldValidity(previous => {
    if (valid) {
      if (!(label in previous)) return previous;
      const next = { ...previous };
      delete next[label];
      return next;
    }
    return previous[label] === false ? previous : { ...previous, [label]: false };
  }), []);
  useEffect(() => {
    if (scope !== "global") return;
    const controller = new AbortController();
    setGlobalVariablesLoading(true);
    setGlobalVariablesError("");
    void api<unknown>("/macro-variables/global", { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      if (!isRecord(value) || typeof value.revision !== "string" || !isRecord(value.variables) || typeof value.experimental !== "boolean") {
        throw new Error("The server returned invalid global macro variables.");
      }
      setGlobalVariables({ revision: value.revision, variables: value.variables, experimental: value.experimental });
      setGlobalVariablesBaseline(formatObject(value.variables));
      setFieldValidity(previous => { const next = { ...previous }; delete next["Global macro variables JSON"]; return next; });
    }).catch(cause => {
      if (!controller.signal.aborted) setGlobalVariablesError(cause instanceof Error ? cause.message : "Could not load global macro variables.");
    }).finally(() => { if (!controller.signal.aborted) setGlobalVariablesLoading(false); });
    return () => controller.abort();
  }, [api, globalVariablesLoadId, scope]);
  const saveGlobalVariables = async () => {
    if (!globalVariables || !globalVariablesDirty || globalVariablesBusy || fieldValidity["Global macro variables JSON"] === false) return;
    const controller = new AbortController();
    globalVariablesRequest.current = controller;
    setGlobalVariablesBusy(true);
    setGlobalVariablesError("");
    let persisting = false;
    try {
      await validateTavernHelperVariables(api, "global", globalVariables.variables, undefined, controller.signal);
      if (controller.signal.aborted) return;
      persisting = true;
      const value = await api<unknown>("/macro-variables/global", {
        method: "PUT",
        body: JSON.stringify({ expectedRevision: globalVariables.revision, variables: globalVariables.variables, experimental: globalVariables.experimental }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!isRecord(value) || typeof value.revision !== "string" || !isRecord(value.variables) || typeof value.experimental !== "boolean") {
        throw new Error("The server returned invalid global macro variables.");
      }
      setGlobalVariables({ revision: value.revision, variables: value.variables, experimental: value.experimental });
      setGlobalVariablesBaseline(formatObject(value.variables));
      setFieldValidity(previous => { const next = { ...previous }; delete next["Global macro variables JSON"]; return next; });
      setMessage(t("Global macro variables saved."));
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (persisting && cause instanceof ApiError && cause.status === 409) setGlobalVariablesError(t("Global variables changed elsewhere. Reload this panel after preserving your draft."));
      else setGlobalVariablesError(cause instanceof Error ? cause.message : "Could not save global macro variables.");
    } finally { if (globalVariablesRequest.current === controller) { globalVariablesRequest.current = null; if (!controller.signal.aborted) setGlobalVariablesBusy(false); } }
  };
  const reloadGlobalVariables = (discardConfirmed = false) => {
    if (!discardConfirmed && globalVariablesDirty && !window.confirm(t("Discard the unsaved global variable draft and reload it?"))) return;
    globalVariablesRequest.current?.abort();
    globalVariablesRequest.current = null;
    setGlobalVariablesBusy(false);
    setGlobalVariables(null);
    setGlobalVariablesBaseline("");
    setFieldValidity(previous => { const next = { ...previous }; delete next["Global macro variables JSON"]; return next; });
    setGlobalVariablesError("");
    setGlobalVariablesLoadId(previous => previous + 1);
  };

  useEffect(() => () => { globalVariablesRequest.current?.abort(); }, []);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => () => { requestRef.current?.abort(); }, []);

  const browserStop = useRef<(() => Promise<void>) | null>(null);
  const registerBrowserStop = useCallback((stop: (() => Promise<void>) | null) => { browserStop.current = stop; }, []);
  const refreshRuntime = useCallback(async (syncSelection = false, signal?: AbortSignal) => {
    setRuntimeError("");
    try {
      const next = assertRuntimeStatus(await api<unknown>("/tavern-helper/runtime", { signal }));
      setRuntime(next);
      if (syncSelection) setRuntimeSelection(next.selection);
      return next;
    } catch (cause) {
      setRuntimeError(cause instanceof Error ? cause.message : "Could not load the Tavern Helper runtime status.");
      return null;
    }
  }, [api]);
  useEffect(() => {
    const controller = new AbortController();
    void refreshRuntime(true, controller.signal);
    return () => controller.abort();
  }, [refreshRuntime]);
  useEffect(() => {
    const controller = new AbortController();
    const errors: string[] = [];
    void Promise.all([
      api<PresetCatalog>("/presets/chat-completion", { signal: controller.signal })
        .then(value => { if (!controller.signal.aborted) setRuntimePresets(value); })
        .catch(cause => { if (!controller.signal.aborted) errors.push(cause instanceof Error ? cause.message : "Could not load presets."); }),
      api<unknown>("/characters", { signal: controller.signal })
        .then(value => { if (!controller.signal.aborted) setRuntimeCharacters(getList<Character>(value)); })
        .catch(cause => { if (!controller.signal.aborted) errors.push(cause instanceof Error ? cause.message : "Could not load characters."); }),
      api<unknown>("/groups", { signal: controller.signal })
        .then(value => {
          if (controller.signal.aborted) return;
          if (!Array.isArray(value)) throw new Error("The server returned an invalid group inventory.");
          const groups = value.flatMap(item => isRecord(item) && typeof item.id === "string" && isRecord(item.group) && typeof item.group.name === "string"
            ? [{ id: item.id, name: item.group.name }]
            : []);
          setRuntimeGroups(groups);
        })
        .catch(cause => { if (!controller.signal.aborted) errors.push(cause instanceof Error ? cause.message : "Could not load groups."); }),
    ]).then(() => { if (!controller.signal.aborted && errors.length) setRuntimeInventoryError(errors.join(" ")); });
    return () => controller.abort();
  }, [api]);
  useEffect(() => {
    const characterId = runtimeSelection.characterId;
    const groupId = runtimeSelection.groupId;
    if (!characterId && !groupId) {
      setRuntimeChats([]);
      return;
    }
    const controller = new AbortController();
    setRuntimeChats([]);
    setRuntimeInventoryError("");
    const path = groupId
      ? `/groups/${encodeURIComponent(groupId)}/chats`
      : `/characters/${encodeURIComponent(characterId!)}/chats`;
    void api<unknown>(path, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(value) || !value.every(item => isRecord(item) && typeof item.id === "string")) throw new Error("The server returned an invalid conversation inventory.");
        setRuntimeChats(value.map(item => ({ id: (item as Record<string, unknown>).id as string })));
      })
      .catch(cause => { if (!controller.signal.aborted) setRuntimeInventoryError(cause instanceof Error ? cause.message : "Could not load conversations."); });
    return () => controller.abort();
  }, [api, runtimeSelection.characterId, runtimeSelection.groupId, inventoryRevision]);
  const selectPublishedCharacter = useCallback((characterId: string, catalog: Character[], chatId?: string) => {
    setRuntimeCharacters(catalog);
    // A new branch can change inventory without changing the owner ID.
    setInventoryRevision(revision => revision + 1);
    setRuntimeSelection(previous => ({ presetName: previous.presetName, characterId, chatId }));
  }, []);
  const selectReviewedGroup = useCallback((groupId: string, name: string, chatId: string) => {
    setRuntimeGroups(groups => [...groups.filter(item => item.id !== groupId), { id: groupId, name }]);
    setInventoryRevision(revision => revision + 1);
    setRuntimeSelection(previous => ({ presetName: previous.presetName, groupId, chatId }));
  }, []);
  const clearRuntimeTarget = useCallback((temporary?: true) => {
    setRuntimeSelection(previous => ({ ...(previous.presetName ? { presetName: previous.presetName } : {}), ...(temporary ? { temporary } : {}) }));
  }, []);
  const selectRuntimeTarget = (value: string) => {
    if (value === runtimeTargetValue) return;
    setRuntimeChats([]);
    if (!value || value === "temporary") {
      clearRuntimeTarget(value === "temporary" ? true : undefined);
      return;
    }
    const separator = value.indexOf(":");
    const kind = value.slice(0, separator);
    const id = value.slice(separator + 1);
    if (separator < 0 || !id || (kind !== "character" && kind !== "group")) return;
    setRuntimeSelection(previous => ({
      ...(previous.presetName ? { presetName: previous.presetName } : {}),
      ...(kind === "character" ? { characterId: id } : { groupId: id }),
    }));
  };

  const updateRuntime = async (path: string, init: RequestInit = {}, scriptKey = "") => {
    setRuntimeBusy(true);
    setRuntimeBusyScript(scriptKey);
    setRuntimeError("");
    setRuntimeMessage("");
    try {
      const next = assertRuntimeStatus(await api<unknown>(path, init));
      setRuntime(next);
      setRuntimeSelection(next.selection);
      setRuntimeLogsVersion(value => value + 1);
      setRuntimeMessage(t("Tavern Helper runtime updated."));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        await refreshRuntime();
        setRuntimeError(t("The runtime selection changed elsewhere. Status was refreshed; review the current selection and try again."));
      } else setRuntimeError(cause instanceof Error ? cause.message : "Could not update the Tavern Helper runtime.");
    } finally {
      setRuntimeBusy(false);
      setRuntimeBusyScript("");
    }
  };
  const nativeContext = () => ({ locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, isMobile: window.matchMedia("(max-width:620px)").matches });
  const applyRuntimeMode = (mode: "native" | "legacy" | "browser") => {
    if (!runtimeSelectionReady) {
      setRuntimeError(t("Select a group conversation before applying this selection."));
      return;
    }
    if (!runtime || mode === runtime.mode) return;
    void (async () => {
      setRuntimeBusy(true); setRuntimeError("");
      try {
        if (runtime.mode === "browser") await browserStop.current?.();
        await updateRuntime("/tavern-helper/runtime/mode", {
          method: "PUT", body: JSON.stringify({ mode, expectedRevision: runtime.revision, ...(runtimeSelection.temporary ? { presetName: runtimeSelection.presetName } : runtimeSelection), nativeContext: nativeContext() }),
        });
      } catch (cause) { setRuntimeError(cause instanceof Error ? cause.message : "The browser realm has not confirmed its destruction."); }
      finally { setRuntimeBusy(false); }
    })();
  };
  const reloadRuntime = () => {
    if (!runtimeSelectionReady) {
      setRuntimeError(t("Select a group conversation before applying this selection."));
      return;
    }
    void updateRuntime("/tavern-helper/runtime/reload", { method: "POST", body: JSON.stringify({ ...(runtimeSelection.temporary ? { presetName: runtimeSelection.presetName } : runtimeSelection), nativeContext: nativeContext() }) });
  };
  const reloadRuntimeScript = (scriptKey: string) => void updateRuntime(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/reload`, { method: "POST" }, scriptKey);
  const runScriptButton = async (scriptKey: string, buttonName: string, instanceId: string) => {
    const actionKey = `button:${scriptKey}:${buttonName}`;
    setRuntimeBusy(true);
    setRuntimeBusyScript(actionKey);
    setRuntimeError("");
    setRuntimeMessage("");
    try {
      await api<unknown>(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/buttons/${encodeURIComponent(buttonName)}`, { method: "POST", body: JSON.stringify({ executionId: runtime?.executionId, instanceId }) });
      await refreshRuntime();
      setRuntimeLogsVersion(value => value + 1);
      setRuntimeMessage(t("Script button event sent."));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        await refreshRuntime();
        setRuntimeError(t("The script changed elsewhere. Status was refreshed; the button was not retried."));
      } else setRuntimeError(cause instanceof Error ? cause.message : t("Could not send the script button event."));
    } finally {
      setRuntimeBusy(false);
      setRuntimeBusyScript("");
    }
  };

  useEffect(() => {
    if (scope === "global") {
      setPresetCatalog(null);
      setCharacters([]);
      setPickerLoading(false);
      setPickerError("");
      return;
    }
    const controller = new AbortController();
    setPickerLoading(true);
    setPickerError("");
    setPresetCatalog(null);
    setCharacters([]);
    const load = async () => {
      try {
        if (scope === "preset") {
          const catalog = await api<PresetCatalog>("/presets/chat-completion", { signal: controller.signal });
          if (controller.signal.aborted) return;
          setPresetCatalog(catalog);
          setPresetName(previous => catalog.presets.some(item => item.name === previous)
            ? previous
            : catalog.presets.find(item => item.name === catalog.activeName)?.name ?? catalog.presets[0]?.name ?? "");
        } else {
          const payload = await api<unknown>("/characters", { signal: controller.signal });
          if (controller.signal.aborted) return;
          const next = getList<Character>(payload);
          setCharacters(next);
          setCharacterId(previous => next.some(item => item.id === previous) ? previous : next[0]?.id ?? "");
        }
      } catch (cause) {
        if (!controller.signal.aborted) setPickerError(cause instanceof Error ? cause.message : "Could not load the available targets.");
      } finally {
        if (!controller.signal.aborted) setPickerLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [api, scope]);

  const publishDataDraft = (data: Record<string, unknown>) => {
    const formatted = JSON.stringify(data, null, 2);
    if (formatted !== undefined) {
      setText(formatted);
      setError("");
      setMessage("");
    }
  };
  const publishTreesDraft = (trees: ScriptTree[]) => {
    if (!validation.data) return;
    try { publishDataDraft(replaceTavernHelperScriptTrees(validation.data, scope, trees)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update the script tree."); }
  };
  const updateSelectedTree = (next: ScriptTree) => publishTreesDraft(updateTreeAtPath(treeResult.trees, scriptPath, next));
  const selectedParentPath = scriptPath.includes(".") ? scriptPath.slice(0, scriptPath.lastIndexOf(".")) : "";
  const selectedSiblings = selectedParentPath ? treeAtPath(treeResult.trees, selectedParentPath)?.scripts ?? [] : treeResult.trees;
  const selectedIndex = Number(scriptPath.slice(scriptPath.lastIndexOf(".") + 1));
  const reorderSelectedTree = (offset: -1 | 1) => {
    if (!scriptPath || !selectedTree) return;
    const nextIndex = selectedIndex + offset;
    if (nextIndex < 0 || nextIndex >= selectedSiblings.length) return;
    const reordered = selectedSiblings.slice();
    [reordered[selectedIndex], reordered[nextIndex]] = [reordered[nextIndex], reordered[selectedIndex]];
    const parent = selectedParentPath ? treeAtPath(treeResult.trees, selectedParentPath) : undefined;
    publishTreesDraft(parent ? updateTreeAtPath(treeResult.trees, selectedParentPath, { ...parent, scripts: reordered }) : reordered);
    setScriptPath(selectedParentPath ? `${selectedParentPath}.${nextIndex}` : String(nextIndex));
  };
  const moveSelectedToFolder = (folderPath: string) => {
    if (!scriptPath || selectedTree?.type !== "script" || folderPath === selectedParentPath) return;
    const destination = folderPath ? treeAtPath(treeResult.trees, folderPath) : undefined;
    if (folderPath && destination?.type !== "folder") return;
    const remaining = removeTreeAtPath(treeResult.trees, scriptPath);
    if (destination) {
      const index = remaining.indexOf(destination);
      publishTreesDraft(updateTreeAtPath(remaining, String(index), { ...destination, scripts: [...(destination.scripts ?? []), selectedTree] }));
      setScriptPath(`${index}.${(destination.scripts ?? []).length}`);
    } else {
      publishTreesDraft([...remaining, selectedTree]);
      setScriptPath(String(remaining.length));
    }
  };
  const copySelectedScript = () => {
    if (selectedTree?.type !== "script") return;
    const copied = { ...structuredClone(selectedTree), id: crypto.randomUUID(), enabled: false };
    publishTreesDraft([...treeResult.trees, copied]);
    setScriptPath(String(treeResult.trees.length));
  };
  const removeSelectedTree = () => {
    if (!scriptPath || !selectedTree || !window.confirm(t(`Remove “${helperTreeLabel(selectedTree)}” from this draft?`))) return;
    publishTreesDraft(removeTreeAtPath(treeResult.trees, scriptPath));
    setScriptPath(scriptPath.includes(".") ? scriptPath.slice(0, scriptPath.lastIndexOf(".")) : "");
  };
  const addScriptTree = (type: "script" | "folder", folderPath = "") => {
    const created: ScriptTree = type === "folder"
      ? { type: "folder", id: crypto.randomUUID(), name: "New folder", enabled: false, icon: "fa-solid fa-folder", color: "#a1a1a1", scripts: [] }
      : { type: "script", id: crypto.randomUUID(), name: "New script", enabled: false, content: "", info: "", data: {}, button: { enabled: true, buttons: [] }, export_with: { data: true, button: true } };
    if (folderPath) {
      const folder = treeAtPath(treeResult.trees, folderPath);
      if (!folder || folder.type !== "folder") return;
      publishTreesDraft(updateTreeAtPath(treeResult.trees, folderPath, { ...folder, scripts: [...(folder.scripts ?? []), created] }));
      setScriptPath(`${folderPath}.${(folder.scripts ?? []).length}`);
      return;
    }
    publishTreesDraft([...treeResult.trees, created]);
    setScriptPath(String(treeResult.trees.length));
  };
  const importScriptDraft = async (files: File[]) => {
    if (!validation.data || !files.length) return;
    if (dirty && !window.confirm(t("Add imported scripts to the current draft?"))) return;
    const controller = startRequest();
    const imported: ScriptTree[] = [];
    const failures: string[] = [];
    try {
      // Publish once so a failed sibling or an interrupted read cannot leave a partial batch.
      for (const file of files) {
        if (!isCurrent(controller) || currentText.current !== text) return;
        try {
          if (file.size > MAX_IMPORT_BYTES) throw new Error(t("JSON files must be no larger than 7 MiB."));
          const buffer = await file.arrayBuffer();
          if (!isCurrent(controller) || currentText.current !== text) return;
          for (const tree of parseTavernHelperScriptImport(new TextDecoder("utf-8", { fatal: true }).decode(buffer))) imported.push(tree);
        } catch (cause) {
          failures.push(t("Could not import {file}: {message}", { file: file.name, message: cause instanceof Error ? cause.message : t("Could not import scripts.") }));
        }
      }
      if (!isCurrent(controller) || currentText.current !== text) return;
      if (imported.length) {
        const combined = appendTavernHelperScriptTrees(treeResult.trees, imported);
        publishTreesDraft(combined);
        setScriptPath(String(treeResult.trees.length));
        setMessage(t("Scripts added to the draft. Save changes to store them; imported scripts were not run."));
      }
      setError(failures.join("\n"));
    } finally { finishRequest(controller); }
  };
  const exportScripts = () => {
    const selected = scriptPath ? treeAtPath(treeResult.trees, scriptPath) : undefined;
    const trees = selected ? [selected] : treeResult.trees;
    const label = scope === "preset" ? presetName : scope === "character" ? characterId : scope;
    const safeLabel = label.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || scope;
    const fileName = `tavern-helper-scripts-${safeLabel}.json`;
    if (scriptExportItems(trees).some(({ tree }) => hasScriptExportData(tree) || hasScriptExportButtons(tree))) {
      setScriptExport({ trees, fileName });
      return;
    }
    const exported = trees.map(tree => tree.type === "script"
      ? { ...tree, export_with: { ...(isRecord(tree.export_with) ? tree.export_with : {}), data: true, button: true } }
      : tree);
    downloadText(JSON.stringify(exported.length === 1 ? exported[0] : exported, null, 2), fileName);
  };
  const updateGlobalEnablement = (key: "global" | "presets" | "characters", value: boolean | string, checked?: boolean) => {
    if (!validation.data) return;
    const script = isRecord(validation.data.script) ? validation.data.script : {};
    const enabled = isRecord(script.enabled) ? script.enabled : {};
    const current = Array.isArray(enabled[key]) ? enabled[key] as unknown[] : [];
    const nextValue = key === "global" ? value === true : (checked ? [...current, value] : current.filter(item => item !== value));
    publishDataDraft({ ...validation.data, script: { ...script, enabled: { ...enabled, [key]: nextValue } } });
  };
  const cancelRequest = () => {
    requestRef.current?.abort();
    requestRef.current = null;
    setBusy(false);
  };
  const clearLoaded = () => {
    cancelRequest();
    globalVariablesRequest.current?.abort();
    globalVariablesRequest.current = null;
    setGlobalVariablesBusy(false);
    setSnapshot(null);
    setText("");
    setBaselineText("");
    setConflicted(false);
    setError("");
    setMessage("");
    setFieldValidity({});
    setScriptPath("");
    setAdvancedOpen(false);
    setBuiltinOpen(false);
  };
  const discardDraft = () => !dirty || window.confirm(t("Discard the unsaved Tavern Helper draft?"));
  const selectScope = (next: HelperScope) => {
    if (next === scope || !discardDraft()) return;
    clearLoaded();
    setScope(next);
  };
  const selectPreset = (next: string) => {
    if (next === presetName || !discardDraft()) return;
    clearLoaded();
    setPresetName(next);
  };
  const selectCharacter = (next: string) => {
    if (next === characterId || !discardDraft()) return;
    clearLoaded();
    setCharacterId(next);
  };
  const startRequest = () => {
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    setError("");
    setMessage("");
    return controller;
  };
  const isCurrent = (controller: AbortController) => requestRef.current === controller && !controller.signal.aborted;
  const finishRequest = (controller: AbortController) => {
    if (requestRef.current === controller) {
      requestRef.current = null;
      setBusy(false);
    }
  };
  const readLatest = async () => {
    if (!discardDraft()) return;
    const target = targetFor(scope, presetName, characterId);
    if (!target) {
      setError(t(scope === "preset" ? "Choose a Chat Completion preset first." : "Choose a character first."));
      return;
    }
    if (scope === "global" && globalVariablesDirty) reloadGlobalVariables(true);
    const controller = startRequest();
    try {
      const next = assertSnapshot(await api<HelperSnapshot>(targetUrl(target), { signal: controller.signal }));
      if (!isCurrent(controller)) return;
      if (next.scope !== target.scope) throw new Error("The server returned data for a different Tavern Helper scope.");
      const formatted = JSON.stringify(next.data, null, 2);
      if (formatted === undefined) throw new Error("The server returned data that cannot be displayed as JSON.");
      setSnapshot(next);
      setText(formatted);
      setBaselineText(formatted);
      setFieldValidity({});
      setScriptPath("");
      setAdvancedOpen(false);
      setConflicted(false);
    } catch (cause) {
      if (isCurrent(controller)) setError(cause instanceof Error ? cause.message : t("Could not load Tavern Helper data."));
    } finally { finishRequest(controller); }
  };
  const saveDraft = async () => {
    if (!snapshot || !validation.data || !helperDirty || conflicted || treeResult.error || helperFieldInvalid || invalidTreeName) return;
    const target = targetFor(scope, presetName, characterId);
    if (!target) return;
    const body: SaveBody = { ...target, data: validation.data, expectedRevision: snapshot.revision };
    const controller = startRequest();
    let persisting = false;
    try {
      if (target.scope !== "global" && JSON.stringify(validation.data.variables) !== JSON.stringify(snapshot.data.variables)) {
        const variables = validation.data.variables === undefined ? EMPTY_OBJECT : validation.data.variables;
        await validateTavernHelperVariables(api, target.scope, variables,
          target.scope === "preset" ? { presetName: target.presetName } : { characterId: target.characterId }, controller.signal);
      }
      if (!isCurrent(controller) || currentText.current !== text) return;
      persisting = true;
      const next = assertSnapshot(await api<HelperSnapshot>("/tavern-helper", {
        method: "PUT", body: JSON.stringify(body), signal: controller.signal,
      }));
      if (!isCurrent(controller)) return;
      if (next.scope !== target.scope) throw new Error("The server returned data for a different Tavern Helper scope.");
      setSnapshot(next);
      setBaselineText(text);
      setFieldValidity({});
      setConflicted(false);
      setMessage(t("Tavern Helper data saved."));
    } catch (cause) {
      if (!isCurrent(controller)) return;
      if (persisting && cause instanceof ApiError && cause.status === 409) {
        setConflicted(true);
        setError(t("This scope changed on the server. Your draft is still here. Reload the latest version to compare or reconcile it; the draft was not retried."));
      } else setError(cause instanceof Error ? cause.message : t("Could not save Tavern Helper data."));
    } finally { finishRequest(controller); }
  };
  const migrateLegacy = async () => {
    if (!snapshot || !snapshot.migrationAvailable || !snapshot.legacyRevision || dirty || conflicted) return;
    if (!window.confirm(t("Migrate the available legacy data into this scope? Your current draft is not included."))) return;
    const target = targetFor(scope, presetName, characterId);
    if (!target) return;
    const body: MigrationBody = {
      ...target,
      expectedRevision: snapshot.revision,
      expectedLegacyRevision: snapshot.legacyRevision,
    };
    const controller = startRequest();
    try {
      const result = assertMigrationResponse(await api<MigrationResponse>("/tavern-helper/migrate", {
        method: "POST", body: JSON.stringify(body), signal: controller.signal,
      }));
      if (!isCurrent(controller)) return;
      if (result.scope !== target.scope) throw new Error("The server returned data for a different Tavern Helper scope.");
      const formatted = JSON.stringify(result.data, null, 2);
      if (formatted === undefined) throw new Error("The server returned data that cannot be displayed as JSON.");
      setSnapshot(result);
      setText(formatted);
      setBaselineText(formatted);
      setConflicted(false);
      setMessage(t(result.idempotent ? "Migration was already applied. The latest data is loaded." : "Migration completed. The latest data is loaded."));
    } catch (cause) {
      if (!isCurrent(controller)) return;
      if (cause instanceof ApiError && cause.status === 409) {
        setConflicted(true);
        setError(t("This scope changed on the server. Your draft is still here. Reload the latest version to compare or reconcile it; migration was not retried."));
      } else setError(cause instanceof Error ? cause.message : t("Could not migrate legacy Tavern Helper data."));
    } finally { finishRequest(controller); }
  };
  const importDraft = async (file: File) => {
    if (file.size > MAX_IMPORT_BYTES) {
      setError(t("JSON files must be no larger than 7 MiB."));
      return;
    }
    if (dirty && !window.confirm(t("Replace the unsaved Tavern Helper draft with this file?"))) return;
    const controller = startRequest();
    try {
      const imported = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (!isCurrent(controller) || currentText.current !== text) return;
      parseData(imported);
      setText(imported);
      setError("");
      setMessage(t("JSON file loaded into the draft. Save to store it."));
    } catch (cause) {
      if (isCurrent(controller)) setError(cause instanceof Error ? cause.message : t("Could not read the JSON file."));
    } finally { finishRequest(controller); }
  };
  const exportDraft = () => {
    if (!snapshot) return;
    const targetLabel = scope === "preset" ? presetName : scope === "character" ? characterId : "global";
    const safeLabel = targetLabel.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || scope;
    downloadText(text, `tavern-helper-${scope}-${safeLabel}.json`);
  };

  const canLoad = scope === "global" || (scope === "preset" ? Boolean(presetName && presetCatalog) : Boolean(characterId && characters.length));
  const migrationBlockedByDraft = dirty && snapshot?.migrationAvailable === true;
  const globalScript = validation.data && isRecord(validation.data.script) ? validation.data.script : {};
  const globalEnabled = isRecord(globalScript.enabled) ? globalScript.enabled : {};
  const enabledPresets = Array.isArray(globalEnabled.presets) ? globalEnabled.presets : [];
  const enabledCharacters = Array.isArray(globalEnabled.characters) ? globalEnabled.characters : [];
  const childJsonInvalid = Object.values(fieldValidity).includes(false);

  return <div className="settings-page helper-page">
    {builtinOpen && snapshot && <TavernHelperBuiltinDialog key={`${scope}:${snapshot.name}:${snapshot.revision}`} onClose={() => setBuiltinOpen(false)} onImport={script => {
      publishTreesDraft(appendTavernHelperScriptTrees(treeResult.trees, [script]));
      setScriptPath(String(treeResult.trees.length));
      setError("");
      setMessage(t("Scripts added to the draft. Save changes to store them; imported scripts were not run."));
    }}/>}
    {scriptExport && <ScriptExportDialog request={scriptExport} onClose={() => setScriptExport(null)}/>}
    {scriptTransfer && <ScriptTransferDialog request={scriptTransfer} api={api} presets={runtimePresets} characters={runtimeCharacters}
      onAttempt={() => setConflicted(true)} onClose={result => {
        setScriptTransfer(null);
        if (result === "saved") setMessage(t("Script transfer saved. Reload both libraries and review the changed code before execution."));
        if (result === "failed") setError(t("The transfer was not retried. Reload both libraries and inspect the outcome before another transfer."));
      }}/>} 
    <div className="settings-heading">
      <div>
        <h1>{t("Tavern Helper data")}</h1>
        <p>{t("Edit script trees, scope settings and variables while preserving fields this editor does not recognize.")}</p>
        <p className="resource-warning" role="note">{t("Native scripts support saved-provider and raw generation, prompt injection, registered function tools, and audio through a connected player. Provider-proposed tools require separate execution approval. Browser DOM APIs require browser mode.")}</p>
      </div>
    </div>

    <TavernHelperQuickReplySettings api={api} disabled={busy || runtimeBusy} onDirtyChange={setQuickReplySettingsDirty}/>

    <section className="settings-card" aria-label={t("Tavern Helper runtime")} aria-busy={runtimeBusy}>
      <div className="resource-actions">
        <div>
          <h2>{t("Script runtime")}</h2>
          <p className="resource-help">{runtime ? `${runtime.mode === "browser" ? t("Browser mode selected") : runtime.mode === "legacy" ? t("Legacy mode selected") : runtime.active ? t("Native runtime active") : t("Native runtime stopped")} · ${t("Revision")}: ${runtime.revision}` : t("Loading runtime status…")}</p>
        </div>
        {runtime && <label className="field">{t("Execution mode")}
          <select aria-label={t("Execution mode")} value={runtime.mode} disabled={runtimeBusy || !runtime.available || !runtimeSelectionReady} onChange={event => applyRuntimeMode(event.target.value as "native" | "legacy" | "browser")}>
            <option value="native">{t("Native")}</option>
            <option value="legacy">{t("Legacy client adapter")}</option>
            <option value="browser">{t("Browser runtime (explicit code approval)")}</option>
          </select>
        </label>}
        <button type="button" className="secondary-btn" disabled={runtimeBusy} onClick={() => void refreshRuntime()}>{t("Refresh status")}</button>
      </div>
      {runtime?.mode === "legacy" && <p className="resource-warning" role="note">{t("Legacy mode is selected. This native client does not start or report whether the separate legacy adapter is running.")}</p>}
      {runtime?.mode === "browser" && runtimeSelectionReady && <TavernHelperBrowserHost api={api} selection={runtimeSelection} onRegisterStop={registerBrowserStop} onSelectCharacter={selectPublishedCharacter} onSelectGroup={selectReviewedGroup} onCloseChat={clearRuntimeTarget}/>}
      <p className="resource-help">{t("Choose the execution context explicitly. These selections are independent from the saved-data editor and apply on mode change or reload.")}</p>
      <div className="resource-actions helper-runtime-selection">
        <label className="field">{t("Runtime preset")}
          <select aria-label={t("Runtime preset")} value={runtimeSelection.presetName ?? ""} disabled={runtimeBusy} onChange={event => {
            const presetName = event.target.value;
            setRuntimeSelection(previous => {
              const next = { ...previous };
              if (presetName) next.presetName = presetName;
              else delete next.presetName;
              return next;
            });
          }}>
            <option value="">{t("No preset selected")}</option>
            {runtimeSelection.presetName && !runtimePresets?.presets.some(item => item.name === runtimeSelection.presetName) && <option value={runtimeSelection.presetName}>{runtimeSelection.presetName} ({t("not in inventory")})</option>}
            {runtimePresets?.presets.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        </label>
        <label className="field">{t("Runtime conversation target")}
          <select aria-label={t("Runtime conversation target")} value={runtimeTargetValue} disabled={runtimeBusy} onChange={event => selectRuntimeTarget(event.target.value)}>
            <option value="">{t("No target selected")}</option>
            {runtime?.mode === "browser" && <option value="temporary">{t("Temporary Assistant chat")}</option>}
            <optgroup label={t("Characters")}>
              {runtimeSelection.characterId && !runtimeCharacters.some(item => item.id === runtimeSelection.characterId) && <option value={`character:${runtimeSelection.characterId}`}>{runtimeSelection.characterId} ({t("not in inventory")})</option>}
              {runtimeCharacters.map(item => <option key={item.id} value={`character:${item.id}`}>{item.name} ({item.id})</option>)}
            </optgroup>
            <optgroup label={t("Groups")}>
              {runtimeSelection.groupId && !runtimeGroups.some(item => item.id === runtimeSelection.groupId) && <option value={`group:${runtimeSelection.groupId}`}>{runtimeSelection.groupId} ({t("not in inventory")})</option>}
              {runtimeGroups.map(item => <option key={item.id} value={`group:${item.id}`}>{item.name} ({item.id})</option>)}
            </optgroup>
          </select>
        </label>
        <label className="field">{t("Runtime conversation")}
          <select aria-label={t("Runtime conversation")} value={runtimeSelection.chatId ?? ""} disabled={runtimeBusy || (!runtimeSelection.characterId && !runtimeSelection.groupId)} onChange={event => setRuntimeSelection(previous => ({ ...previous, chatId: event.target.value || undefined }))}>
            <option value="">{t("No conversation selected")}</option>
            {runtimeSelection.chatId && !runtimeChats.some(item => item.id === runtimeSelection.chatId) && <option value={runtimeSelection.chatId}>{runtimeSelection.chatId} ({t("not in inventory")})</option>}
            {runtimeChats.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select>
        </label>
      </div>
      {!runtimeSelectionReady && <p className="resource-warning" role="status">{t("Select a group conversation before applying this selection.")}</p>}
      {runtimeInventoryError && <p className="resource-warning" role="alert">{runtimeInventoryError}</p>}
      {runtime?.mode !== "browser" && <p className="resource-help">{runtime?.mode === "legacy" ? t("Reload is unavailable in legacy mode from this client.") : t("Reloading starts or refreshes the native scripts for the chosen context.")}</p>}
      <div className="resource-actions">
        <button type="button" className="secondary-btn" disabled={runtimeBusy || !runtime?.available || runtime.mode !== "native" || !runtimeSelectionReady} onClick={reloadRuntime}>{t("Reload scripts")}</button>
        <button type="button" className="secondary-btn" disabled={runtimeBusy || !runtime?.available || runtime.mode !== "native" || !runtime.active} onClick={() => void updateRuntime("/tavern-helper/runtime/stop", { method: "POST", body: JSON.stringify(runtime?.executionId ? { executionId: runtime.executionId } : {}) })}>{t("Stop runtime")}</button>
      </div>
      {runtimeError && <p className="resource-warning" role="alert">{runtimeError}</p>}
      {runtimeMessage && <p className="resource-help" role="status">{runtimeMessage}</p>}
      {runtime?.mode === "native" && runtime.active && runtime.executionId && <TavernHelperQuickReplyAutomation key={runtime.executionId} api={api} executionId={runtime.executionId} disabled={runtimeBusy}/>}
      {runtime && runtime.mode === "native" && runtime.scripts.length > 0 ? <div className="resource-list">
        {runtime.scripts.map(script => <div className="resource-list-row helper-runtime-script" key={script.key}>
          <div>
            <strong>{script.name}</strong>
            <p className="resource-help">{script.source} · {script.state}{script.error ? ` · ${script.error}` : ""}</p>
            {script.buttons.some(button => button.visible) && <div className="helper-runtime-buttons" aria-label={t("Visible script buttons")}>{script.buttons.filter(button => button.visible).map((button, index) => {
              const actionKey = `button:${script.key}:${button.name}`;
              return <button type="button" className="secondary-btn" key={`${button.name}-${index}`} aria-label={`${script.name}: ${button.name}`} disabled={runtimeBusy || !runtime.available || !runtime.active || !runtime.executionId || runtime.mode !== "native"} onClick={() => void runScriptButton(script.key, button.name, script.instanceId)}>{runtimeBusyScript === actionKey ? t("Sending…") : button.name}</button>;
            })}</div>}
            {Object.keys(script.schemas).length > 0 && <details className="advanced-json helper-schemas"><summary>{t("Registered schemas")} ({Object.keys(script.schemas).length})</summary><pre className="safe-pre">{JSON.stringify(script.schemas, null, 2)}</pre></details>}
            <RuntimeScriptLogs api={api} scriptKey={script.key} refreshKey={runtimeLogsVersion} disabled={runtimeBusy || !runtime.available || !runtime.active || runtime.mode !== "native" || script.state !== "running"}/>
            <RuntimeScriptSlash api={api} scriptKey={script.key} refreshKey={runtimeLogsVersion} disabled={runtimeBusy || !runtime.available || !runtime.active || runtime.mode !== "native" || script.state !== "running"}/>
          </div>
          <button type="button" className="secondary-btn" disabled={runtimeBusy || !runtime.available || !runtime.active || runtime.mode !== "native"} onClick={() => reloadRuntimeScript(script.key)}>{runtimeBusyScript === script.key ? t("Reloading…") : t("Reload")}</button>
        </div>)}
      </div> : runtime?.mode === "browser" ? null : <p className="resource-help">{runtime?.mode === "legacy" ? t("Native script execution state is not available while legacy mode is selected.") : t("No enabled native scripts are active for this selection.")}</p>}
      {runtime?.diagnostics.length ? <details>
        <summary>{t("Runtime diagnostics")} ({runtime.diagnostics.length})</summary>
        <ul>{runtime.diagnostics.map((item, index) => <li key={`${item.scriptKey ?? "runtime"}-${index}`}>{item.scriptKey ? `${item.scriptKey}: ` : ""}{item.message}</li>)}</ul>
      </details> : null}
    </section>
    <section className="settings-card" aria-label={t("Tavern Helper data editor")} aria-busy={busy}>
      <div className="resource-actions">
        <label className="field">
          {t("Scope")}
          <select value={scope} disabled={busy} onChange={event => selectScope(event.target.value as HelperScope)}>
            <option value="global">{t("Global")}</option>
            <option value="preset">{t("Chat Completion preset")}</option>
            <option value="character">{t("Character")}</option>
          </select>
        </label>
        {scope === "preset" && <label className="field">
          {t("Preset")}
          <select value={presetName} disabled={busy || pickerLoading || !presetCatalog} onChange={event => selectPreset(event.target.value)}>
            {!presetName && <option value="">{t("Choose a preset")}</option>}
            {presetCatalog?.presets.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        </label>}
        {scope === "character" && <label className="field">
          {t("Character")}
          <select value={characterId} disabled={busy || pickerLoading || !characters.length} onChange={event => selectCharacter(event.target.value)}>
            {!characterId && <option value="">{t("Choose a character")}</option>}
            {characters.map(item => <option key={item.id} value={item.id}>{item.name} ({item.id})</option>)}
          </select>
        </label>}
        <button type="button" className="secondary-btn" disabled={busy || !canLoad} onClick={() => void readLatest()}>
          {busy ? t("Working…") : snapshot ? t("Reload data") : t("Load data")}
        </button>
      </div>
      <p className="resource-help">{t(scope === "global" ? "Global settings and script trees are stored in this document, including script.scripts." : "Preset and character data store script trees and variables in scripts and variables.")}</p>

      {pickerLoading && <p className="resource-help" role="status">{t("Loading available targets…")}</p>}
      {!pickerLoading && scope === "preset" && presetCatalog?.presets.length === 0 && <p className="resource-help">{t("No Chat Completion presets are available on this server.")}</p>}
      {!pickerLoading && scope === "character" && characters.length === 0 && <p className="resource-help">{t("No characters are available on this server.")}</p>}
      {pickerError && <p className="resource-warning" role="alert">{pickerError}</p>}
      {error && <p className="resource-warning" role="alert">{error}</p>}
      {message && <p className="resource-help" role="status">{message}</p>}

      {snapshot ? <>
        <div className="resource-actions">
          <div>
            <h2>{snapshot.name}</h2>
            <p className="resource-help">{t("Revision")}: <code>{snapshot.revision}</code></p>
          </div>
          {dirty && <span className="resource-warning" role="status">{t("Unsaved draft")}</span>}
        </div>
        {snapshot.migrationAvailable && <div className="resource-warning" role="status">
          <p>{t("Legacy data is available for this scope. Migration is a separate, explicit action and does not include an unsaved draft.")}</p>
          {migrationBlockedByDraft && <p>{t("Export your draft, then reload this scope before migrating.")}</p>}
        </div>}
        {conflicted && <div className="resource-warning" role="status">
          {t("Saving is paused because the inspected revision is stale. Reload only after preserving any edits you want to reconcile.")}
        </div>}
        {scope === "global" && validation.data && <section className="helper-scope-enablement" aria-label={t("Script scopes")}>
          <h3>{t("Global script availability")}</h3>
          <label className="check-field"><input type="checkbox" checked={globalEnabled.global !== false} disabled={busy} onChange={event => updateGlobalEnablement("global", event.target.checked)}/>{t("Enable global scripts")}</label>
          <div className="form-grid">
            <fieldset className="helper-scope-list"><legend>{t("Enable scripts for presets")}</legend>
              {runtimePresets?.presets.map(item => <label className="check-field" key={item.name}><input type="checkbox" disabled={busy} checked={enabledPresets.includes(item.name)} onChange={event => updateGlobalEnablement("presets", item.name, event.target.checked)}/>{item.name}</label>)}
              {!runtimePresets?.presets.length && <p className="resource-help">{t("No presets are available in the current inventory.")}</p>}
            </fieldset>
            <fieldset className="helper-scope-list"><legend>{t("Enable scripts for characters")}</legend>
              {runtimeCharacters.map(item => <label className="check-field" key={item.id}><input type="checkbox" disabled={busy} checked={enabledCharacters.includes(item.id)} onChange={event => updateGlobalEnablement("characters", item.id, event.target.checked)}/>{item.name} ({item.id})</label>)}
              {!runtimeCharacters.length && <p className="resource-help">{t("No characters are available in the current inventory.")}</p>}
            </fieldset>
          </div>
        </section>}

        <section className="helper-script-management" aria-label={t("Script trees")}>
          <div className="resource-actions">
            <div><h2>{t("Script trees")}</h2><p className="resource-help">{t(scope === "global" ? "Global scripts are stored at script.scripts." : "This scope stores scripts alongside its variables.")}</p></div>
            <input ref={scriptImportRef} hidden type="file" accept="application/json,.json" multiple onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ""; if (files.length) void importScriptDraft(files); }}/>
            <button type="button" className="secondary-btn" disabled={busy || !validation.data || Boolean(treeResult.error) || childJsonInvalid} onClick={() => addScriptTree("script")}>{t("Add script")}</button>
            <button type="button" className="secondary-btn" disabled={busy || !validation.data || Boolean(treeResult.error) || childJsonInvalid} onClick={() => addScriptTree("folder")}>{t("Add folder")}</button>
            {selectedTree?.type === "folder" && <button type="button" className="secondary-btn" disabled={busy || childJsonInvalid} onClick={() => addScriptTree("script", scriptPath)}>{t("Add script to folder")}</button>}
            <button type="button" className="secondary-btn" disabled={busy || !validation.data || Boolean(treeResult.error)} onClick={() => scriptImportRef.current?.click()}>{t("Import scripts")}</button>
            <button type="button" className="secondary-btn" disabled={busy || !validation.data || Boolean(treeResult.error) || childJsonInvalid} onClick={() => setBuiltinOpen(true)}>{t("Built-in script library")}</button>
            <button type="button" className="secondary-btn" disabled={busy || childJsonInvalid || invalidTreeName || !treeResult.trees.length} onClick={exportScripts}>{selectedTree ? t("Export selected script") : t("Export scripts")}</button>
            {selectedTree && <button type="button" className="secondary-btn danger-button" disabled={busy || childJsonInvalid} onClick={removeSelectedTree}>{t("Remove selected")}</button>}
          </div>
          {treeResult.error && <p className="resource-warning" role="alert">{treeResult.error} {t("Use Advanced JSON to repair this tree.")}</p>}
          {invalidTreeName && <p className="resource-warning" role="alert">{t("Script and folder names cannot be empty.")}</p>}
          {!treeResult.error && treeResult.trees.length > 0 && <ScriptTreeList trees={treeResult.trees} selectedPath={scriptPath} disabled={busy || childJsonInvalid} onSelect={setScriptPath} onToggle={(path, tree) => publishTreesDraft(updateTreeAtPath(treeResult.trees, path, tree))}/>}
          {!treeResult.error && !treeResult.trees.length && <p className="resource-help">{t("This scope has no scripts yet. Add a script or import a script JSON file.")}</p>}
          {scriptPath && selectedTree && <div className="resource-actions">
            {selectedTree.type === "script" && <button type="button" className="secondary-btn" disabled={busy || childJsonInvalid || invalidTreeName} onClick={copySelectedScript}>{t("Copy script in this scope")}</button>}
            <button type="button" className="secondary-btn" disabled={busy || dirty || conflicted || invalidTreeName} onClick={() => {
              const source = targetFor(scope, presetName, characterId);
              if (source && snapshot && typeof selectedTree.id === "string") setScriptTransfer({ source: { ...source, expectedRevision: snapshot.revision }, id: selectedTree.id, name: helperTreeLabel(selectedTree), folder: selectedTree.type === "folder" });
            }}>{t("Transfer to another scope")}</button>
            <button type="button" className="secondary-btn" disabled={busy || childJsonInvalid || selectedIndex === 0} onClick={() => reorderSelectedTree(-1)}>{t("Move up")}</button>
            <button type="button" className="secondary-btn" disabled={busy || childJsonInvalid || selectedIndex === selectedSiblings.length - 1} onClick={() => reorderSelectedTree(1)}>{t("Move down")}</button>
            {selectedTree.type === "script" && <label className="field">{t("Script folder")}
              <select aria-label={t("Script folder")} value={selectedParentPath} disabled={busy || childJsonInvalid} onChange={event => moveSelectedToFolder(event.target.value)}>
                <option value="">{t("Outside folders")}</option>
                {treeResult.trees.map((tree, index) => tree.type === "folder" ? <option key={index} value={String(index)}>{helperTreeLabel(tree)}</option> : null)}
              </select>
            </label>}
          </div>}
          {selectedTree && <ScriptEditor key={scriptPath} node={selectedTree} disabled={busy} onChange={updateSelectedTree} onValidity={onFieldValidity}/>} 
        </section>

        {scope === "global" ? <section className="helper-variables" aria-label={t("Global macro variables")}>
          <h2>{t("Global macro variables")}</h2>
          <p className="resource-help">{t("These variables use the existing global macro store and are saved with its own revision check.")}</p>
          {globalVariablesLoading && <p role="status">{t("Loading global variables…")}</p>}
          {globalVariablesError && <p className="resource-warning" role="alert">{globalVariablesError}</p>}
          {globalVariables && <JsonObjectField label="Global macro variables JSON" value={globalVariables.variables} disabled={globalVariablesBusy} onChange={variables => setGlobalVariables(current => current ? { ...current, variables } : current)} onValidity={onFieldValidity}/>}
          <div className="resource-actions"><button type="button" className="secondary-btn" disabled={globalVariablesBusy || globalVariablesLoading} onClick={() => reloadGlobalVariables()}>{t("Reload global variables")}</button><button type="button" className="primary-btn" disabled={globalVariablesBusy || globalVariablesLoading || !globalVariablesDirty || fieldValidity["Global macro variables JSON"] === false} onClick={() => void saveGlobalVariables()}>{t("Save global variables")}</button></div>
        </section> : validation.data && <section className="helper-variables" aria-label={t("Scope variables")}>
          <h2>{t("Scope variables")}</h2>
          {validation.data.variables !== undefined && !isRecord(validation.data.variables) && <p className="resource-warning" role="alert">{t("Stored variables are not a JSON object. Repair them in Advanced JSON before saving.")}</p>}
          <JsonObjectField label="Scope variables JSON" value={isRecord(validation.data.variables) ? validation.data.variables : EMPTY_OBJECT} disabled={busy} onChange={variables => publishDataDraft({ ...validation.data, variables })} onValidity={onFieldValidity}/>
        </section>}

        <details className="advanced-json" open={advancedOpen} onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
          <summary>{t("Advanced JSON")}</summary>
          <p className="resource-help">{t("This view includes all fields, including unknown data. Changes are still saved only with the inspected revision.")}</p>
          <label className="field" htmlFor="tavern-helper-json">{t("Saved data JSON")}</label>
          <textarea id="tavern-helper-json" className="resource-json" aria-invalid={Boolean(validation.error)} aria-describedby={validation.error ? "tavern-helper-json-error" : undefined}
            spellCheck={false} autoCapitalize="off" autoCorrect="off" disabled={busy} value={text}
            onChange={event => { setText(event.target.value); setFieldValidity({}); setScriptPath(""); setMessage(""); }}/>
          {validation.error && <p id="tavern-helper-json-error" className="resource-warning" role="alert">{validation.error}</p>}
          <div className="resource-actions">
            <input ref={fileRef} hidden type="file" accept="application/json,.json" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importDraft(file); }}/>
            <button type="button" className="secondary-btn" disabled={busy} onClick={() => fileRef.current?.click()}>{t("Import full data JSON")}</button>
            <button type="button" className="secondary-btn" disabled={busy} onClick={exportDraft}>{t("Export full data draft")}</button>
            {snapshot.migrationAvailable && <button type="button" className="secondary-btn" disabled={busy || dirty || conflicted || !snapshot.legacyRevision} onClick={() => void migrateLegacy()}>{t("Migrate legacy data")}</button>}
          </div>
        </details>
        <div className="settings-card-foot">
          <span>{dirty ? t("Draft not saved") : t("Inspected data")}</span>
          <button type="button" className="primary-btn" disabled={busy || !helperDirty || Boolean(validation.error) || Boolean(treeResult.error) || childJsonInvalid || invalidTreeName || conflicted} onClick={() => void saveDraft()}>
            {t("Save changes")}
          </button>
        </div>
      </> : <p className="resource-help" role="status">{t("Choose a scope and target, then load its saved data. Nothing is saved until you choose Save changes.")}</p>}
    </section>
  </div>;
}
