"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { TavernHelperScriptTree } from "@/lib/tavern-helper";

const root = "https://testingcf.jsdelivr.net/gh/StageDog/tavern_resource/";
// Published names and resource paths from the pinned Helper Builtin.vue catalog.
const categories = [
  ["Experience", [["输入助手", "输入助手"]]],
  ["Character cards", [["删除角色卡时删除绑定的主要世界书", "删除角色卡时删除绑定的主要世界书"]]],
  ["Worldbooks", [["世界书强制自定义排序", "世界书强制自定义排序"], ["一键禁用条目递归", "一键禁用条目递归"], ["世界书繁简互换: 一键将繁体/简体世界书翻译成简体/繁体", "世界书繁简互换"]]],
  ["Presets", [["预设防误触", "预设防误触"], ["预设条目更多按钮: 一键新增预设条目", "预设条目更多按钮"], ["保存预设条目时直接保存预设", "保存提示词时保存预设"], ["切换预设时提醒还没有保存", "切换预设时提醒还没有保存"]]],
  ["Links and bindings", [["标签化: 随世界书、预设或链接配置自动开关正则、提示词条目", "标签化"], ["角色卡绑定预设: 切换到某个角色卡时自动切换为对应预设", "角色卡绑定预设"]]],
  ["Model context", [["深度条目排斥器: 让深度条目只能在 D0 或 D9999", "深度条目排斥器"], ["压缩相邻消息: 让 AI 对内容理解更连贯", "压缩相邻消息"], ["token数过多提醒: 防止玩傻子AI", "token数过多提醒"]]],
  ["Miscellaneous", [["取消代码块高亮", "取消代码块高亮"]]],
] as const;

async function readInfo(slug: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(root + "src/酒馆助手/" + slug + "/README.md", { signal, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" });
  const limit = 1024 * 1024;
  if (Number(response.headers.get("Content-Length")) > limit) { await response.body?.cancel(); throw Error("Script information exceeds 1 MiB."); }
  if (!response.body) throw Error("Script information response has no body.");
  const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw Error("Script information exceeds 1 MiB.");
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
  } finally { await reader.cancel(); reader.releaseLock(); }
  const text = parts.join("");
  return response.ok ? text : `获取脚本信息失败: (${response.status}) ${text}`;
}

export function TavernHelperBuiltinDialog({ onImport, onClose }: { onImport(script: TavernHelperScriptTree): void; onClose(): void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [information, setInformation] = useState<{ name: string; text: string } | null>(null);
  const [added, setAdded] = useState("");
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal(); closeButton.current?.focus();
    return () => { request.current?.abort(); request.current = null; node?.close(); };
  }, []);
  const load = async (name: string, slug: string, append: boolean) => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const timer = window.setTimeout(() => controller.abort(new Error("Script information request timed out.")), 10_000);
    setBusy(true); setError(""); setAdded(""); setInformation(null);
    try {
      const info = await readInfo(slug, controller.signal);
      if (controller.signal.aborted || request.current !== controller) return;
      setInformation({ name, text: info });
      if (append) {
        onImport({ type: "script", id: crypto.randomUUID(), name, enabled: false, content: `import '${root}dist/酒馆助手/${slug}/index.js'`, info,
          button: { enabled: true, buttons: [] }, data: {} });
        setAdded(name);
      }
    } catch (cause) {
      if (request.current === controller) setError(cause instanceof Error ? cause.message : t("Could not load script information."));
    } finally {
      window.clearTimeout(timer);
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  };
  return <dialog ref={dialog} className="native-display-popup native-display-result-dialog native-display-popup-wide helper-builtin-dialog" aria-labelledby="helper-builtin-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="helper-builtin-title">{t("Built-in script library")}</h2>
    <div className="native-display-popup-content">
      <p className="resource-help">{t("Examples from the source catalog. Reading notes or adding a script contacts the external jsDelivr CDN without account credentials. Remote script code is not downloaded or executed here.")}</p>
      <p className="resource-help">{t("Add to the currently inspected library as a new disabled draft. Save changes separately. DOM-dependent examples need the approved browser runtime.")}</p>
      {busy && <p role="status">{t("Loading script information…")}</p>}
      {error && <p className="resource-warning" role="alert">{t(error)}</p>}
      {added && <p role="status">{t("Added {name} to the draft; not saved or executed.", { name: added })}</p>}
      {information && <section aria-label={t("Author notes")}><h3>{information.name}</h3><pre className="safe-pre">{information.text}</pre></section>}
      {categories.map(([category, scripts]) => <section key={category}><h3>{t(category)}</h3><ul className="helper-builtin-list">
        {scripts.map(([name, slug]) => <li key={slug}><span>{name}</span><div className="resource-actions">
          <button type="button" className="secondary-btn" disabled={busy} aria-label={t("Read notes for {name}", { name })} onClick={() => void load(name, slug, false)}>{t("Read notes")}</button>
          <button type="button" className="secondary-btn" disabled={busy} aria-label={t("Add {name} to draft", { name })} onClick={() => void load(name, slug, true)}>{t("Add to draft")}</button>
        </div></li>)}
      </ul></section>)}
    </div>
    <div className="native-display-popup-actions"><button ref={closeButton} type="button" className="secondary-btn" onClick={onClose}>{t("Close")}</button></div>
  </dialog>;
}
