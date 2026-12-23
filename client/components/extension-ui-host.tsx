"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ExtensionPromptSourceRegistrar, ExtensionPromptSnapshot } from "@/lib/extension-prompts";
import type { ExtensionGenerationState } from "@/lib/extension-chat";
import type { ExtensionChatSelection } from "@/lib/extension-types";
import { openExtensionSocket } from "@/lib/api";
import { extensionProjectionDocument } from "@/lib/extension-projection";
import { useI18n } from "@/lib/i18n";
import { messageOf, type Data } from "@/lib/workspace";
import { Notice, useDraftGuard } from "./document-editor";

type HostSession = {
  channel: string; abort: AbortController; socket?: ReturnType<typeof openExtensionSocket>;
  ready: boolean; stopped: boolean; promptSequence: number;
  authorNoteInit?: Promise<void>;
  requests?: Map<string, { fingerprint: string; result: Promise<Record<string, unknown>> }>;
  promptRead?: { id: number; resolve: (value: ExtensionPromptSnapshot) => void; reject: (error: Error) => void };
};

export function ExtensionUiHost({ extension, readOnly, onDirtyChange, externalDirty = false, onPrintMessages, onReloadCurrentChat, onSetSendButtonsEnabled, onInitializeAuthorsNote, onRetireAuthorsNote, selection, generationState, onRegisterPromptSource }: { extension: Data; readOnly: boolean; onDirtyChange: (dirty: boolean) => void; externalDirty?: boolean; onPrintMessages?: (signal?: AbortSignal) => Promise<void>; onReloadCurrentChat?: (signal?: AbortSignal) => Promise<void>; onSetSendButtonsEnabled?: (enabled: boolean, signal: AbortSignal) => void; onInitializeAuthorsNote?: (owner: string, signal: AbortSignal) => void | Promise<void>; onRetireAuthorsNote?: (owner: string) => void; selection?: ExtensionChatSelection; generationState?: ExtensionGenerationState; onRegisterPromptSource?: ExtensionPromptSourceRegistrar }) {
  const { t, locale } = useI18n();
  const [frameDocument, setFrameDocument] = useState("");
  const [busy, setBusy] = useState(false), [ready, setReady] = useState(false);
  const [error, setError] = useState(""), [dirty, setDirty] = useState(false);
  const iframe = useRef<HTMLIFrameElement>(null);
  const session = useRef<HostSession | null>(null);
  const generation = useRef(generationState ?? { isSendPress: false, isGroupGenerating: false });
  const discard = useDraftGuard(dirty || externalDirty, onDirtyChange);
  const stop = (current: HostSession) => {
    if (current.stopped) return;
    current.stopped = true; current.abort.abort(); current.socket?.close();
    if (current.authorNoteInit) onRetireAuthorsNote?.(current.channel);
    current.promptRead?.reject(Error("Extension runtime disconnected. Reload before submitting."));
  };
  useLayoutEffect(() => {
    generation.current = generationState ?? { isSendPress: false, isGroupGenerating: false };
    const current = session.current;
    if (current?.ready && !current.stopped) {
      try { current.socket?.send({ type: "generation-state", value: generation.current }); } catch { stop(current); }
    }
  }, [generationState]);

  useEffect(() => {
    let active = true;
    const receive = (event: MessageEvent) => {
      const current = session.current;
      if (!active || !current || current.stopped || event.source !== iframe.current?.contentWindow || event.data?.channel !== current.channel) return;
      const post = (data: object) => { if (active && session.current === current && !current.stopped) iframe.current?.contentWindow?.postMessage({ ...data, channel: current.channel }, "*"); };
      const data = event.data;
      if (data.type === "projection-ready") {
        if (current.socket) return;
        try {
          current.socket = openExtensionSocket({
            extensionId: extension.id, readOnly, locale, selection,
            generationState: generation.current, promptInjectionEnabled: Boolean(onRegisterPromptSource),
            printMessages: Boolean(onPrintMessages), sendButtons: Boolean(onSetSendButtonsEnabled), snapshotReferences: true,
          }, message => {
            if (!active || session.current !== current || current.stopped) return;
            if (message.type === "dom" || message.type === "browser") { post(message); return; }
            if (message.type === "ready") { current.ready = true; setReady(true); setBusy(false); current.socket?.send({ type: "generation-state", value: generation.current }); return; }
            if (message.type === "dirty") { setDirty(message.dirty === true); return; }
            if (message.type === "diagnostic" || message.type === "fatal") {
              setError(String(message.message ?? "Extension failed.").slice(0, 4096));
              if (message.type === "fatal") { setBusy(false); setReady(false); stop(current); }
              return;
            }
            if (message.type === "prompt-snapshot") {
              const pending = current.promptRead;
              if (!pending || pending.id !== message.id) return;
              message.error ? pending.reject(Error(String(message.error))) : pending.resolve(message.value);
              return;
            }
            if (message.type === "client-request") {
              const receipt = (status: "applied" | "rejected" | "cancelled", error?: string, observation?: Record<string, unknown>) => ({
                type: "operation-receipt", version: 1, operation: message.operation, operationId: message.operationId,
                sequence: message.sequence, ownerId: message.ownerId, executionId: message.executionId,
                surfaceEpoch: message.surfaceEpoch, status, ...(error ? { error: error.slice(0, 4096) } : {}),
                ...(observation ? { observation } : {}),
              });
              if (typeof message.operationId !== "string" || message.operationId.length === 0 || message.operationId.length > 128) {
                if (!current.stopped) current.socket?.send(receipt("rejected", "Invalid extension operation request."));
                return;
              }
              const fingerprint = JSON.stringify([message.version, message.operation, message.operationId, message.sequence, message.ownerId,
                message.executionId, message.surfaceEpoch, message.grantRevision, message.selection, message.deadlineMs, message.payload]);
              const prior = current.requests?.get(message.operationId);
              if (prior) {
                if (prior.fingerprint !== fingerprint) current.socket?.send(receipt("rejected", "Conflicting duplicate extension operation request."));
                else void prior.result.then(value => { if (!current.stopped) current.socket?.send(value); });
                return;
              }
              current.requests ??= new Map();
              if (current.requests.size >= 128) {
                const oldest = current.requests.keys().next().value;
                if (oldest !== undefined) current.requests.delete(oldest);
              }
              const result = (async () => {
                try {
                  const emptyPayload = !message.payload || typeof message.payload !== "object" || Array.isArray(message.payload) || Object.keys(message.payload).length === 0;
                  if (message.version !== 1 || typeof message.operation !== "string" || !Number.isSafeInteger(message.sequence) || message.sequence < 1
                    || typeof message.ownerId !== "string" || typeof message.executionId !== "string" || typeof message.surfaceEpoch !== "string"
                    || message.surfaceEpoch.length === 0 || message.surfaceEpoch.length > 128 || !Number.isSafeInteger(message.deadlineMs) || message.deadlineMs < 1 || message.deadlineMs > 30000) throw Error("Invalid extension operation request.");
                  if (message.operation === "printMessages" && onPrintMessages) {
                    if (!emptyPayload) throw Error("Invalid printMessages payload.");
                    await onPrintMessages(current.abort.signal);
                  } else if (message.operation === "reloadCurrentChat" && onReloadCurrentChat) {
                    if (!emptyPayload) throw Error("Invalid reloadCurrentChat payload.");
                    await onReloadCurrentChat(current.abort.signal);
                  } else if (message.operation === "setSendButtonsEnabled" && onSetSendButtonsEnabled && typeof message.payload?.enabled === "boolean"
                    && Object.keys(message.payload).length === 1) {
                    await onSetSendButtonsEnabled(message.payload.enabled, current.abort.signal);
                  } else if (message.operation === "initAuthorsNote" && onInitializeAuthorsNote) {
                    if (!emptyPayload) throw Error("Invalid initAuthorsNote payload.");
                    if (!current.authorNoteInit) current.authorNoteInit = Promise.resolve(onInitializeAuthorsNote(current.channel, current.abort.signal));
                    await current.authorNoteInit;
                    if (current.stopped || current.abort.signal.aborted) throw Error("Extension interface was retired during Author's Note initialization.");
                  } else throw Error("Unsupported extension client operation.");
                  return receipt("applied", undefined, {});
                } catch (cause) {
                  return receipt(current.abort.signal.aborted ? "cancelled" : "rejected", messageOf(cause));
                }
              })();
              current.requests.set(message.operationId, { fingerprint, result });
              void result.then(value => { if (!current.stopped) current.socket?.send(value); });
            }
          }, () => {
            if (!active || session.current !== current || current.stopped) return;
            stop(current); setReady(false); setBusy(false);
            setError("Extension runtime disconnected. Inspect unsaved settings before reloading.");
          });
        } catch (cause) { stop(current); setBusy(false); setError(messageOf(cause)); }
        return;
      }
      if (data.type === "diagnostic") { setError(String(data.message).slice(0, 4096)); return; }
      if (data.type === "event" || data.type === "resize" || data.type === "browser-result") {
        try { current.socket?.send(data); } catch (cause) { stop(current); setBusy(false); setError(messageOf(cause)); }
      }
    };
    const retire = () => { const current = session.current; if (current) stop(current); };
    window.addEventListener("message", receive);
    window.addEventListener("pagehide", retire);
    window.addEventListener("freeze", retire);
    return () => {
      active = false; window.removeEventListener("pagehide", retire); window.removeEventListener("freeze", retire);
      if (session.current) stop(session.current); window.removeEventListener("message", receive);
    };
  }, [extension.id, readOnly, locale, selection, onPrintMessages, onReloadCurrentChat, onSetSendButtonsEnabled, onInitializeAuthorsNote, onRetireAuthorsNote, onRegisterPromptSource]);

  const launch = () => {
    if (!discard()) return;
    if (session.current) stop(session.current);
    const current: HostSession = { channel: crypto.randomUUID(), abort: new AbortController(), ready: false, stopped: false, promptSequence: 0 };
    session.current = current;
    setReady(false); setDirty(false); setBusy(true); setError("");
    onRegisterPromptSource?.(() => new Promise<ExtensionPromptSnapshot>((resolve, reject) => {
      if (session.current !== current || current.stopped || !current.ready || current.promptRead) { reject(Error("Extension prompt source is not ready. Close or reload its interface before submitting.")); return; }
      const id = ++current.promptSequence;
      const finish = (cause?: Error, value?: ExtensionPromptSnapshot) => {
        if (current.promptRead?.id !== id) return;
        current.promptRead = undefined; clearTimeout(timer);
        cause ? reject(cause) : resolve(value!);
      };
      const timer = setTimeout(() => finish(Error("Extension prompt filters timed out. No native request was sent.")), 10000);
      current.promptRead = { id, resolve: value => finish(undefined, value), reject: cause => finish(cause) };
      try { current.socket!.send({ type: "collect-prompts", id }); } catch (cause) { finish(Error(messageOf(cause))); }
    }), current.abort.signal);
    setFrameDocument(extensionProjectionDocument(current.channel, crypto.randomUUID().replaceAll("-", "")));
  };
  return <section className="settings-card extension-ui-host" aria-busy={busy}>
    <div className="resource-actions"><h2>{extension.displayName}</h2><button className="secondary-btn" disabled={busy} onClick={launch}>{t(frameDocument ? "Reload extension UI" : "Load extension UI")}</button></div>
    <p className="resource-help">{t("Extension scripts run in an isolated server VM. This interface displays their virtual DOM and sends input and layout results over an authenticated WebSocket.")}</p>
    {readOnly && <p className="resource-warning">{t("Extension settings are read-only on this server.")}</p>}
    <p className="resource-help">{t("Extension browser storage is temporary and clears when this interface reloads or closes. Persistent settings must use the extension settings API.")}</p>
    <Notice error={error}/>
    {frameDocument ? <><p role="status" className="resource-help">{t(ready ? "Extension modules loaded. Unsupported host APIs appear as diagnostics." : "Loading extension modules…")}</p><iframe ref={iframe} title={extension.displayName} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={frameDocument} className="extension-ui-frame"/></> : <p className="resource-help">{t("Load the extension UI to configure it. Selecting an extension does not execute its scripts.")}</p>}
    {dirty && <p role="status" className="resource-warning">{t("Unsaved draft")}</p>}
  </section>;
}
