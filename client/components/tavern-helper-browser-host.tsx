"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { activeConnectionBase, ApiError, getList, type Character, type ApiRequestInit } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import type { TavernHelperRuntimeSelection } from "@/lib/tavern-helper";
import {
  assertBrowserExecutionAdmission, assertBrowserExecutionGrant, assertBrowserExecutionOwner,
  browserExecutionIdentity, inspectBrowserExecution,
  type BrowserExecutionInspection, type BrowserExecutionOwner,
} from "@/lib/tavern-helper-browser";
import { createBrowserExecutionRealm } from "@/lib/tavern-helper-browser-realm";
import {
  createBrowserGenerationConsentCoordinator,
  type BrowserGenerationConsentCoordinator, type BrowserGenerationConsentPrompt,
} from "@/lib/tavern-helper-browser-generation-consent";
import { parsePersonaCatalog } from "@/lib/persona-context";

type Api = <T>(path: string, init?: ApiRequestInit) => Promise<T>;
type Session = {
  owner: BrowserExecutionOwner; epoch: number; realm?: ReturnType<typeof createBrowserExecutionRealm>;
  abort: AbortController; timer?: ReturnType<typeof setTimeout>; startup?: ReturnType<typeof setTimeout>;
  stopping?: Promise<void>; ready: boolean; readyPending: boolean; lastRequest: number; pending: number;
  terminalCharacterWrite?: { reason: Error; target?: { close: true; temporary?: true } | { avatar: string; revision: string; chatId?: string } | { groupId: string; revision: string; chatId: string }; deadline?: ReturnType<typeof setTimeout> };
  generationConsent?: BrowserGenerationConsentCoordinator;
};
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const messageOf = (error: unknown) => error instanceof ApiError && isObject(error.details) && error.details.requiresReview === true
  ? "The approved browser state changed and requires a fresh review. Earlier command effects may already be saved. This realm was destroyed; inspect saved state and approve the new plan before continuing. It was not replayed."
  : error instanceof Error ? error.message : "Browser execution failed. Inspect its admission before starting again.";

function SourceBrowserGenerationConsentDialog({ prompt, onConfirm, onCancel }: {
  prompt: BrowserGenerationConsentPrompt; onConfirm(): void; onCancel(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal(); cancel.current?.focus();
    return () => node?.close();
  }, []);
  return <dialog ref={dialog} className="native-display-popup source-browser-send-dialog" aria-labelledby="source-generation-consent-title" aria-describedby="source-generation-consent-warning"
    style={{ width: "min(36rem, calc(100vw - 2rem))", maxHeight: "calc(100dvh - 2rem)", overflow: "auto", boxSizing: "border-box" }}
    onCancel={event => { event.preventDefault(); if (!prompt.submitting) onCancel(); }}>
    <h2 id="source-generation-consent-title">Authorize source generation?</h2>
    <p>{prompt.target.kind === "group" ? "Group" : "Character"}: <b>{prompt.target.id}</b><br/>Chat: <b>{prompt.target.chatId}</b></p>
    {prompt.speaker ? <p style={{ overflowWrap: "anywhere" }}>Speaker: <bdi>{prompt.speaker.name}</bdi> (<bdi>{prompt.speaker.avatar}</bdi>)</p> : null}
    <p>Generation kind: <b>{prompt.type}</b></p>
    <p className="resource-help" style={{ overflowWrap: "anywhere" }}>Caller ID: <code>{prompt.clientRequestId}</code><br/>Request ID: <code>{prompt.requestId}</code><br/>Prepared transcript revision: <code>{prompt.transcriptRevision}</code></p>
    <p>{prompt.text === "" ? "The exact literal source input is empty." : "Exact literal source input:"}</p>
    <pre className="source-browser-send-text" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "40dvh", overflow: "auto" }}>{prompt.text}</pre>
    <p id="source-generation-consent-warning" className="resource-warning">Each confirmation authorizes one potentially billable provider request using saved connections. Code approval is not per-request consent. Source settings and lifecycle callbacks remain active and may still cancel this request before dispatch. Authorization is not a completed generation; inspect durable work in Generation recovery.</p>
    <p>Confirmation expires at {new Date(prompt.expiresAt).toLocaleTimeString()}. Cancel or Escape denies this request. A lost decision is never automatically retried.</p>
    <div className="resource-actions">
      <button ref={cancel} autoFocus type="button" className="secondary-btn" disabled={prompt.submitting} onClick={onCancel}>Cancel</button>
      <button type="button" className="primary-btn" disabled={prompt.submitting} onClick={onConfirm}>Authorize request</button>
    </div>
    {prompt.submitting && <p role="status">Saving the decision. Do not submit again if its reply is lost.</p>}
  </dialog>;
}

type PersonaReview = { revision: string; avatarId?: string; debounce: boolean };

function SavedPersonas({ api, review }: { api: Api; review: PersonaReview }) {
  const { t } = useI18n();
  const [list, setList] = useState<{ rows: { id: string; name: string }[]; selectedId: string } | null>(null);
  const [failure, setFailure] = useState("");
  const target = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = async () => {
      try {
        const value = await api<unknown>("/personas", { signal });
        if (signal.aborted) return;
        const catalog = parsePersonaCatalog(value);
        if (catalog.revision !== review.revision || (review.avatarId && !catalog.personas.some(row => row.id === review.avatarId))) {
          throw Error(t("Personas changed before review. Reload the catalog."));
        }
        const rows = catalog.personas.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
        setList({ rows, selectedId: catalog.selectedId });
      } catch (cause) { if (!signal.aborted) setFailure(messageOf(cause)); }
    };
    const timer = setTimeout(refresh, review.debounce ? 1000 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, review, t]);
  useLayoutEffect(() => {
    const row = target.current, container = row?.parentElement;
    if (row && container) container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top;
  }, [list]);
  if (failure) return <p className="resource-warning" role="alert">{failure}</p>;
  if (!list) return null;
  return <section aria-label={t("Saved personas")}>
    <h4>{t("Saved personas")}</h4>
    {list.rows.length ? <ul style={{ maxHeight: "14rem", overflow: "auto", overflowWrap: "anywhere" }}>
      {list.rows.map(row => <li key={row.id} aria-current={row.id === review.avatarId || undefined} ref={row.id === review.avatarId ? target : undefined}>
        {row.id === review.avatarId ? <strong><bdi>{row.name}</bdi></strong> : <bdi>{row.name}</bdi>} <code><bdi>{row.id}</bdi></code>
        {row.id === list.selectedId && <> · {t("Selected persona")}</>}
      </li>)}
    </ul> : <p>{t("No saved personas")}</p>}
  </section>;
}


export function TavernHelperBrowserHost({ api, selection, onRegisterStop, onSelectCharacter, onSelectGroup, onCloseChat }: {
  api: Api; selection: TavernHelperRuntimeSelection; onRegisterStop: (stop: (() => Promise<void>) | null) => void;
  onSelectCharacter: (id: string, catalog: Character[], chatId?: string) => void;
  onSelectGroup: (id: string, name: string, chatId: string) => void;
  onCloseChat: (temporary?: true) => void;
}) {
  const { t, locale } = useI18n();
  const [inspection, setInspection] = useState<BrowserExecutionInspection | null>(null);
  const [owner, setOwner] = useState<BrowserExecutionOwner | null>(null);
  const [personaReview, setPersonaReview] = useState<PersonaReview | null>(null);
  const [busy, setBusy] = useState(false), [confirmed, setConfirmed] = useState(false), [allowData, setAllowData] = useState(true);
  const [allowNetwork, setAllowNetwork] = useState(false);
  const [allowAudio, setAllowAudio] = useState(false);
  const [allowFiles, setAllowFiles] = useState(false);
  const [allowDownloads, setAllowDownloads] = useState(false);
  const [allowGeneration, setAllowGeneration] = useState(false);
  const [allowSend, setAllowSend] = useState(false);
  const [generationConsentPrompt, setGenerationConsentPrompt] = useState<BrowserGenerationConsentPrompt | null>(null);
  const [allowLiveChat, setAllowLiveChat] = useState(false);
  const [allowPersonaAuto, setAllowPersonaAuto] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [unresolved, setUnresolved] = useState(false);
  const mounted = useRef(false), epoch = useRef(0), surface = useRef<HTMLDivElement>(null), current = useRef<Session | null>(null);
  const observed = useRef<BrowserExecutionOwner | null>(null);
  const pendingAdmission = useRef<{ id: string; neverCreated: boolean } | null>(null);
  const storageKey = `st-jsr-browser-admission:${activeConnectionBase()}`;
  const selectionKey = JSON.stringify(selection);
  const requestedCapabilities = ["dom", "network", ...(allowData ? ["data"] : []), ...(allowAudio && allowData ? ["audio"] : []), ...(allowFiles ? ["files"] : []), ...(allowDownloads ? ["downloads"] : []), ...(allowGeneration ? ["generation"] : []), ...(allowLiveChat ? ["live-chat"] : []), ...(allowPersonaAuto ? ["persona-auto"] : []), ...(allowSend ? ["send"] : [])];
  const capabilitiesComplete = inspection?.requiredCapabilities.every(capability => requestedCapabilities.includes(capability)) === true;
  const capabilityDependenciesComplete = (!allowAudio || allowData && inspection?.availableCapabilities.includes("audio") === true) && (!allowFiles || allowData && inspection?.availableCapabilities.includes("files") === true) && (!allowGeneration || allowData) && (!allowPersonaAuto || allowData && inspection?.availableCapabilities.includes("persona-auto") === true) && (!allowSend || allowData && allowGeneration && inspection?.availableCapabilities.includes("send") === true) && (!allowLiveChat || allowData && inspection?.availableCapabilities.includes("live-chat") === true);
  const publishOwner = useCallback((value: BrowserExecutionOwner | null) => { observed.current = value; if (mounted.current) setOwner(value); }, []);
  const clearAdmission = useCallback(() => {
    sessionStorage.removeItem(storageKey); pendingAdmission.current = null;
    if (mounted.current) setUnresolved(false);
  }, [storageKey]);
  const stopSession = useCallback(async (session: Session) => {
    // Remove the executable realm synchronously before awaiting any server acknowledgement.
    session.generationConsent?.dispose();
    session.realm?.dispose(); surface.current?.replaceChildren(); session.abort.abort();
    clearTimeout(session.timer); clearTimeout(session.startup);
    clearTimeout(session.terminalCharacterWrite?.deadline);
    if (session.stopping) return session.stopping;
    const stopping = (async () => {
      const value = assertBrowserExecutionOwner(await api("/tavern-helper/browser/stop", {
        method: "POST", body: JSON.stringify({ ...browserExecutionIdentity(session.owner), realmDestroyed: true }),
      }));
      if (current.current === session) {
        current.current = null; clearAdmission();
        if (session.epoch === epoch.current) publishOwner(value);
      }
    })();
    session.stopping = stopping;
    try { await stopping; } catch (cause) { session.stopping = undefined; throw cause; }
  }, [api, clearAdmission, publishOwner]);
  const stopBeforeModeChange = useCallback(async () => {
    if (current.current) return stopSession(current.current);
    if (observed.current && observed.current.status !== "stopped") throw Error("The previous realm belongs to another interface or its destruction is unconfirmed. Stop it in its owning interface before switching modes.");
    if (pendingAdmission.current) throw Error("Inspect the pending browser admission before switching modes.");
  }, [stopSession]);
  const failSession = useCallback((session: Session, cause: unknown, persona?: PersonaReview) => {
    if (current.current !== session || session.abort.signal.aborted) return;
    if (mounted.current) { setError(messageOf(cause)); setInspection(null); setConfirmed(false); }
    // Only the terminal write itself can request a handoff. A manual stop,
    // superseding selection or lost destruction receipt must not navigate.
    const terminal = session.terminalCharacterWrite;
    const target = terminal?.reason === cause ? terminal?.target : undefined;
    if (target) setBusy(true);
    const stillCurrent = () => mounted.current && session.epoch === epoch.current;
    void stopSession(session).then(async () => {
      if (!stillCurrent() || current.current || observed.current?.status !== "stopped"
        || observed.current.executionId !== session.owner.executionId) return;
      if (persona) setPersonaReview(persona);
      if (!target) return;
      if ("close" in target) {
        onCloseChat(target.temporary);
        return;
      }
      if ("groupId" in target) {
        const descriptor = await api<unknown>("/groups/" + encodeURIComponent(target.groupId));
        if (!stillCurrent() || current.current) return;
        if (!isObject(descriptor) || descriptor.id !== target.groupId || descriptor.revision !== target.revision || !isObject(descriptor.group)
          || typeof descriptor.group.name !== "string" || !Array.isArray(descriptor.group.chats) || !descriptor.group.chats.includes(target.chatId)) {
          throw Error(t("The group changed before selection. Review the catalog before continuing."));
        }
        onSelectGroup(target.groupId, descriptor.group.name, target.chatId);
        return;
      }
      const catalog = getList<Character>(await api<unknown>("/characters"));
      if (!stillCurrent() || current.current) return;
      const card = catalog.find(item => item.avatar === target.avatar && item.id + ".png" === target.avatar && item.revision === target.revision);
      if (!card) throw Error(t("The saved character changed before selection. Review the catalog before continuing."));
      onSelectCharacter(card.id, catalog, target.chatId);
    }).catch(failure => {
      if (stillCurrent()) setError(`${messageOf(cause)} ${messageOf(failure)}`);
    }).finally(() => { if (target && stillCurrent()) setBusy(false); });
  }, [api, onSelectCharacter, onSelectGroup, onCloseChat, stopSession, t]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    try {
      const id = sessionStorage.getItem(storageKey);
      if (id) { pendingAdmission.current = { id, neverCreated: false }; setUnresolved(true); }
    } catch (cause) { setError(messageOf(cause)); }
    void api<{ owner: unknown }>("/tavern-helper/browser/owner", { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) publishOwner(value.owner === null ? null : assertBrowserExecutionOwner(value.owner));
    }).catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause)); });
    return () => {
      mounted.current = false; controller.abort();
      if (current.current) void stopSession(current.current).catch(() => {});
    };
  }, [api, publishOwner, stopSession, storageKey]);
  useEffect(() => { onRegisterStop(stopBeforeModeChange); return () => onRegisterStop(null); }, [onRegisterStop, stopBeforeModeChange]);
  useLayoutEffect(() => {
    const selectionEpoch = ++epoch.current; setInspection(null); setConfirmed(false); setAllowAudio(false); setAllowLiveChat(false); setAllowSend(false); setBusy(false);
    setPersonaReview(null);
    return () => {
      epoch.current = selectionEpoch + 1;
      if (current.current) void stopSession(current.current).catch(cause => { if (mounted.current) setError(messageOf(cause)); });
    };
  }, [selectionKey, stopSession]);

  const inspect = async () => {
    setPersonaReview(null);
    const contextEpoch = epoch.current;
    const isCurrent = () => mounted.current && epoch.current === contextEpoch;
    setBusy(true); setError(""); setNotice(""); setConfirmed(false);
    try { const value = await inspectBrowserExecution(api, selection); if (isCurrent()) { setInspection(value); if (!value.availableCapabilities.includes("audio")) setAllowAudio(false); if (!value.availableCapabilities.includes("files")) setAllowFiles(false); if (!value.availableCapabilities.includes("live-chat")) setAllowLiveChat(false); publishOwner(value.owner); } }
    catch (cause) { if (isCurrent()) setError(messageOf(cause)); }
    finally { if (isCurrent()) setBusy(false); }
  };
  const approve = async () => {
    if (!inspection || !confirmed || !allowNetwork || !capabilitiesComplete || !capabilityDependenciesComplete) return;
    const contextEpoch = epoch.current;
    const isCurrent = () => mounted.current && epoch.current === contextEpoch;
    setBusy(true); setError("");
    try {
      await stopBeforeModeChange();
      if (!isCurrent()) return;
      const grant = assertBrowserExecutionGrant(await api("/tavern-helper/browser/grant", {
        method: "PUT", body: JSON.stringify({ selection: inspection.plan.selection, expectedRevision: inspection.grant.revision,
          expectedPlanDigest: inspection.planDigest, confirmExecution: true, capabilities: requestedCapabilities }),
      }));
      if (isCurrent()) { setInspection({ ...inspection, grant }); setConfirmed(false); setNotice(t("Browser code approved. Approval does not start execution.")); }
    } catch (cause) { if (isCurrent()) setError(messageOf(cause)); }
    finally { if (isCurrent()) setBusy(false); }
  };
  const inspectPending = async () => {
    const pending = pendingAdmission.current;
    if (!pending) return;
    setBusy(true); setError("");
    try {
      const result = await api<{ abandoned: boolean; owner: unknown }>("/tavern-helper/browser/abandon", { method: "POST", body: JSON.stringify({ admissionId: pending.id }) });
      if (result.abandoned) { clearAdmission(); setNotice(t("The unseen admission was permanently abandoned. No execution was replayed.")); }
      else {
        const found = assertBrowserExecutionOwner(result.owner); publishOwner(found);
        if (found.status === "stopped") clearAdmission();
        else if (pending.neverCreated) {
          // This component knows it never created a realm for this caller key.
          const stopped = assertBrowserExecutionOwner(await api("/tavern-helper/browser/stop", { method: "POST", body: JSON.stringify({ ...browserExecutionIdentity(found), realmDestroyed: true }) }));
          publishOwner(stopped); clearAdmission();
        } else setNotice(t("The admission exists. Its old realm must be destroyed by its owning interface; observation does not authorize another execution."));
      }
    } catch (cause) { if (mounted.current) setError(messageOf(cause)); }
    finally { if (mounted.current) setBusy(false); }
  };
  const start = async () => {
    if (!inspection || !capabilitiesComplete || !surface.current || current.current || pendingAdmission.current) return;
    const contextEpoch = epoch.current;
    const resourceBaseUrl = activeConnectionBase() || window.location.origin;
    const isCurrent = () => mounted.current && epoch.current === contextEpoch;
    setBusy(true); setError(""); setNotice("");
    const admissionId = crypto.randomUUID();
    const pending = { id: admissionId, neverCreated: true };
    try {
      // Persist only the caller key, never a bearer, code document or credential.
      sessionStorage.setItem(storageKey, admissionId);
      pendingAdmission.current = pending; setUnresolved(true);
      const admitted = assertBrowserExecutionAdmission(await api("/tavern-helper/browser/start", {
        method: "POST", body: JSON.stringify({ admissionId, expectedGrantRevision: inspection.grant.revision,
          expectedPlanDigest: inspection.planDigest, selection: inspection.plan.selection, locale }), timeoutMs: 120_000,
      }));
      if (!admitted.executionAuthorized) {
        pending.neverCreated = false;
        if (isCurrent()) { publishOwner(admitted.owner); setNotice(t("This admission is observation only. It did not authorize execution.")); }
        return;
      }
      if (admitted.owner.admissionId !== admissionId || admitted.owner.grantRevision !== inspection.grant.revision || admitted.owner.planDigest !== inspection.planDigest) throw Error("The admitted owner does not match the approved request. Inspect it before another action.");
      if (!isCurrent()) {
        const stopped = assertBrowserExecutionOwner(await api("/tavern-helper/browser/stop", { method: "POST", body: JSON.stringify({ ...browserExecutionIdentity(admitted.owner), realmDestroyed: true }) }));
        if (pendingAdmission.current === pending) clearAdmission();
        if (isCurrent()) publishOwner(stopped);
        return;
      }
      if (!admitted.document || !surface.current) throw Error("The admitted browser document or mount point is missing.");
      publishOwner(admitted.owner);
      const session: Session = { owner: admitted.owner, epoch: contextEpoch, abort: new AbortController(), ready: false, readyPending: false, lastRequest: 0, pending: 0 };
      current.current = session;
      session.generationConsent = createBrowserGenerationConsentCoordinator({
        api, owner: session.owner, base: activeConnectionBase(), storage: localStorage,
        active: () => current.current === session && !session.abort.signal.aborted && epoch.current === session.epoch,
        prompt: value => { if (mounted.current) setGenerationConsentPrompt(value); },
        decided: receipt => {
          if (mounted.current) setNotice(receipt.state === "authorized"
            ? `Source request authorized. Caller ID ${receipt.clientRequestId}; request ${receipt.requestId}. Source settings and lifecycle remain active and may still cancel it. Authorization is not completion; use Generation recovery to observe durable work.`
            : `Source request cancelled. Caller ID ${receipt.clientRequestId}; request ${receipt.requestId}. No generation completion is implied.`);
        },
        failed: cause => failSession(session, cause),
      });
      const receive = (message: unknown) => {
        if (current.current !== session || session.abort.signal.aborted || !isObject(message)) return;
        if (session.terminalCharacterWrite) {
          if (message.type === "resource" || message.type === "save") failSession(session, session.terminalCharacterWrite.reason);
          return;
        }
        if (message.type === "diagnostic") { setError(String(message.message ?? "Browser diagnostic").slice(0, 4096)); return; }
        if (message.type === "fatal") { failSession(session, Error(String(message.message ?? "Browser runtime stopped."))); return; }
        if (message.type === "ready") {
          if (session.ready || session.readyPending) return;
          session.readyPending = true;
          void api("/tavern-helper/browser/ready", { method: "POST", body: JSON.stringify(browserExecutionIdentity(session.owner)), signal: session.abort.signal }).then(value => {
            if (current.current !== session || session.abort.signal.aborted || session.terminalCharacterWrite) return;
            session.owner = assertBrowserExecutionOwner(value); session.ready = true; clearTimeout(session.startup); publishOwner(session.owner);
          }).catch(cause => failSession(session, cause));
          return;
        }
        if (message.type !== "resource" && message.type !== "save") return;
        const id = message.id;
        if (!Number.isSafeInteger(id) || Number(id) <= session.lastRequest || session.pending >= 16) { failSession(session, Error("Invalid or repeated browser request. It was not replayed.")); return; }
        session.lastRequest = Number(id); session.pending++;
        void api<unknown>("/tavern-helper/browser/requests", {
          method: "POST", signal: session.abort.signal,
          body: JSON.stringify({ ...browserExecutionIdentity(session.owner), requestId: String(id), type: message.type, operation: message.operation, args: message.args, patch: message.patch }),
        }).then(reply => {
          if (current.current !== session || session.abort.signal.aborted || session.terminalCharacterWrite) return;
          if (!isObject(reply) || reply.status !== "done") throw Error("The browser operation is pending or uncertain. It was not replayed.");
          if (isObject(reply.error) && reply.error.code === "unknown") throw Error(`${String(reply.error.message ?? "The browser operation outcome is unknown.")} This realm was destroyed. Inspect saved state before another action; do not replay the request.`);
          if (isObject(reply.result) && reply.result.requiresReview === true) {
            const checkpoint = message.type === "resource" && message.operation === "slash.poll" && !reply.error
              && reply.result.state === "done" && isObject(reply.result.reviewTarget) ? reply.result.reviewTarget : undefined;
            const reason = Error(checkpoint || message.operation === "chats.select" ? t("Conversation selection requires a fresh review. The old browser runtime stopped. Inspect and approve the new target before running scripts.")
              : message.operation === "characters.select" ? t("Character selection requires a fresh review. The old browser runtime stopped. Inspect and approve the new target before running scripts.") : reply.result.state === "error"
              ? "The approved browser state changed and requires a fresh review. Earlier command effects may already be saved. This realm was destroyed; inspect saved state and approve the new plan before continuing. It was not replayed."
              : "The browser operation was saved and requires a fresh review. This realm was destroyed; inspect and approve the new plan before continuing. It was not replayed.");
            if (checkpoint) {
              if (checkpoint.close === true || checkpoint.temporary === true) {
                session.terminalCharacterWrite = { reason, target: { close: true, temporary: checkpoint.temporary === true ? true : undefined } };
                failSession(session, reason);
                return;
              }
              const { chatId, avatar, renamedFrom, groupId, selectRevision: revision } = checkpoint;
              if (typeof chatId !== "string" || !chatId || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)) throw reason;
              const selectedAvatar = selection.characterId && selection.characterId + ".png";
              const matchesCharacter = selectedAvatar && (renamedFrom === undefined ? avatar === selectedAvatar
                : renamedFrom === selectedAvatar && chatId === selection.chatId && typeof avatar === "string" && avatar !== selectedAvatar);
              const target = selection.groupId && groupId === selection.groupId && avatar === undefined && renamedFrom === undefined ? { groupId: selection.groupId, revision, chatId }
                : matchesCharacter && groupId === undefined ? { avatar: String(avatar), revision, chatId } : undefined;
              if (target) session.terminalCharacterWrite = { reason, target };
              failSession(session, reason);
              return;
            }
            if (message.type === "resource" && (message.operation === "personas.commit" || message.operation === "personas.delete") && !reply.error && reply.result.fresh === true) {
              const { review, render } = reply.result;
              if (isObject(review) && typeof review.revision === "string" && /^[a-f0-9]{64}$/.test(review.revision)
                && (message.operation === "personas.delete" || typeof review.avatarId === "string" && review.avatarId)
                && isObject(render) && (render.requested === "immediate" || render.requested === "debounced")) {
                failSession(session, reason, { revision: review.revision, avatarId: typeof review.avatarId === "string" ? review.avatarId : undefined, debounce: render.requested === "debounced" });
                return;
              }
            }
            if (message.type !== "resource" || typeof message.operation !== "string" || !["chats.select", "characters.select", "characters.duplicate", "characters.source-delete", "characters.source-update", "characters.source-create"].includes(message.operation) || reply.error || reply.result.fresh !== true) throw reason;
            // The owner is already fenced. Allow local character notifications,
            // never another operation (including Slash acknowledgements) or an open-ended listener.
            clearTimeout(session.timer);
            clearTimeout(session.startup);
            session.generationConsent?.dispose();
            const avatar = message.operation === "chats.select" || message.operation === "characters.select" || message.operation === "characters.source-create" ? reply.result.avatar
              : message.operation === "characters.duplicate" ? reply.result.newAvatar : undefined;
            const revision = reply.result.selectRevision;
            const chatId = message.operation === "chats.select" && typeof reply.result.chatId === "string" ? reply.result.chatId : undefined;
            const groupId = reply.result.groupId;
            const target = typeof revision !== "string" || !revision ? undefined
              : typeof avatar === "string" ? { avatar, revision, chatId }
              : chatId && typeof groupId === "string" ? { groupId, revision, chatId } : undefined;
            session.terminalCharacterWrite = { reason, target, deadline: setTimeout(() => failSession(session, reason), 1000) };
            session.realm?.send({ type: "result", id, value: reply.result });
            return;
          }
          const failure = isObject(reply.error) ? String(reply.error.message ?? "Browser operation failed.") : undefined;
          // Only this actual, owner-scoped backend poll reply can launch parent consent. Never inspect a guest callback as approval.
          const value = !failure && message.type === "resource" && message.operation === "generation.poll"
            ? session.generationConsent!.intercept(message.args, reply.result) : reply.result;
          if (current.current === session && !session.abort.signal.aborted) session.realm?.send({ type: "result", id, ...(failure ? { error: failure } : { value }) });
        }).catch(cause => failSession(session, cause)).finally(() => session.pending--);
      };
      pending.neverCreated = false;
      try {
        session.realm = createBrowserExecutionRealm({ container: surface.current, document: admitted.document, channel: session.owner.executionId,
          downloadsEnabled: admitted.grant.capabilities.includes("downloads"),
          resourceBaseUrl, leaseExpiresAt: session.owner.leaseExpiresAt, onMessage: receive, onFailure: cause => failSession(session, cause) });
      } catch (cause) { surface.current.replaceChildren(); failSession(session, cause); return; }
      const heartbeat = async () => {
        if (current.current !== session || session.abort.signal.aborted || session.terminalCharacterWrite) return;
        try {
          const renewed = assertBrowserExecutionOwner(await api("/tavern-helper/browser/renew", { method: "POST", body: JSON.stringify(browserExecutionIdentity(session.owner)), signal: session.abort.signal, timeoutMs: 10_000 }));
          if (current.current !== session || session.abort.signal.aborted || session.terminalCharacterWrite) return;
          if (!session.realm?.renewLease(renewed.leaseExpiresAt)) throw Error("The browser realm expired and cannot be resumed.");
          session.owner = renewed; publishOwner(renewed); session.timer = setTimeout(() => void heartbeat(), 5000);
        } catch (cause) { failSession(session, cause); }
      };
      session.startup = setTimeout(() => failSession(session, Error("Browser startup did not complete. The realm was destroyed; it was not restarted.")), 30_000);
      session.timer = setTimeout(() => void heartbeat(), 5000);
    } catch (cause) { if (isCurrent()) setError(messageOf(cause)); }
    finally { if (isCurrent()) setBusy(false); }
  };
  const approved = allowNetwork && capabilitiesComplete && capabilityDependenciesComplete && inspection && inspection.grant.planDigest === inspection.planDigest && inspection.grant.capabilities.length === requestedCapabilities.length && requestedCapabilities.every(capability => inspection.grant.capabilities.includes(capability));
  const active = owner && owner.status !== "stopped";
  return <section className="extension-ui-host" aria-label={t("Browser script runtime")} aria-busy={busy}>
    <h3>{t("Browser script runtime")}</h3>
    <p className="resource-help">{t("Scripts execute in an isolated browser document with real same-origin child frames. The API bearer stays outside that document. Selecting browser mode does not execute code.")}</p>
    <p className="resource-warning">{t("Browser scripts require explicit outbound-network approval: DOM and CSP are not a network firewall, and approved code may send permitted account data to external services. Managed generation is a separate, optional approval for billable requests using saved connections; the API bearer and saved provider credentials stay outside the realm. Audio is not granted by default and requires separate approval plus an explicitly connected native player. Clipboard and persistent storage are not granted; this is not full JS-Slash-Runner compatibility.")}</p>
    <div className="resource-actions">
      <button type="button" className="secondary-btn" disabled={busy || Boolean(current.current)} onClick={() => void inspect()}>{t("Inspect browser code")}</button>
      <button type="button" className="primary-btn" disabled={busy || !approved || Boolean(active) || unresolved} onClick={() => void start()}>{t("Start approved browser runtime")}</button>
      <button type="button" className="secondary-btn" disabled={busy || !current.current} onClick={() => { const session = current.current; if (session) void stopSession(session).catch(cause => setError(messageOf(cause))); }}>{t("Destroy browser realm")}</button>
      {unresolved && <button type="button" className="secondary-btn" disabled={busy || Boolean(current.current)} onClick={() => void inspectPending()}>{t("Inspect pending admission")}</button>}
    </div>
    <p className="resource-help" role="status">{owner ? `${t("Browser owner")}: ${owner.status} · ${owner.executionId}` : t("No browser execution owner is registered.")}</p>
    {inspection && <div className="plugin-confirmation">
      <p className="resource-help">{inspection.package.extensionId} · {inspection.package.version}</p>
      <p className="resource-help">{t("Bundle SHA-256")}: {inspection.plan.bundleDigest}</p>
      <p className="resource-help">{t("Plan SHA-256")}: {inspection.planDigest}</p>
      <p className="resource-help">{t("Required approvals")}: {inspection.requiredCapabilities.join(", ")}</p>
      <p className="resource-help">{t("DOM approval exposes the selected chat (at most the latest 500 committed rows), selected avatar pixels without embedded card metadata, and the extension's initial settings to approved code, even when further native bridge access is disabled. HTML follows native-safe-showdown-v1, not upstream formatter parity.")}</p>
      {inspection.scripts.map(script => <details key={`${script.scope}:${script.source}:${script.id}`}><summary>{script.name} · {script.scope} · {script.source}</summary><p className="resource-help">{script.contentDigest}</p><pre className="safe-pre">{script.content}</pre></details>)}
      {inspection.plan.selection.temporary && <p className="resource-warning">{t("Temporary Assistant messages and local variables disappear when this runtime stops. Account changes, uploads and external requests are not temporary.")}</p>}
      {inspection.plan.chat && <details aria-label={t("Rendered chat HTML")}>
        <summary>{t("Rendered chat HTML")} · {inspection.chatMessages.length}</summary>
        <p className="resource-help">{t("Chat revision")}: {inspection.plan.chat.revision}</p>
        <p className="resource-help">{t("Chat HTML SHA-256")}: {inspection.plan.chat.contentDigest}</p>
        <p className="resource-warning">{t(allowLiveChat ? "With live chat approved, the source renderer may execute code blocks in new messages or updated reasoning without a new per-message review. Permitted account data may leave through approved browser networking." : "The source renderer can execute message code blocks. Inspect this exact HTML; changing the transcript or rendered HTML requires new approval.")}</p>
        {inspection.chatMessages.map(message => <details key={message.index}><summary>{message.index} · {message.name}</summary><pre className="safe-pre">{message.html}</pre></details>)}
      </details>}
      <label className="check-field"><input type="checkbox" checked={allowNetwork} disabled={busy || Boolean(active)} onChange={event => { setAllowNetwork(event.target.checked); setConfirmed(false); }}/>{t("Allow outbound browser networking for this approved code, including loading remote code outside the local plan digest and sending permitted account data to external services.")}</label>
      <label className="check-field"><input type="checkbox" checked={allowData} disabled={busy || Boolean(active)} onChange={event => { setAllowData(event.target.checked); if (!event.target.checked) { setAllowAudio(false); setAllowFiles(false); setAllowGeneration(false); setAllowLiveChat(false); setAllowSend(false); setAllowPersonaAuto(false); } setConfirmed(false); }}/>{t("Allow account data, settings, exact character PNG duplication and character deletion (including silent deletion with chats), Persona creation, editing, deletion, selection and locks, Worldbook content and bindings, selected-chat message edits, and raw character, preset, Worldbook or character-chat imports through the named native bridge; provider credentials remain private. Raw character imports can replace cards, extract embedded sprites, refresh a pristine current greeting and save a source-gated embedded Worldbook. Raw preset imports save and select the preset. Character, preset, Worldbook and chat writes require fresh review. Interrupted sprite/card/greeting/book writes or preset save/selection may leave partial changes; do not retry them automatically.")}</label>
      <p className="resource-help">{t("Scripts can request a character or conversation switch. Creation selects by default; duplication selects only on request. The old runtime stops before the target changes. Inspect the new target before running scripts.")}</p>
      <p className="resource-help">{t("Account-data approval also allows raw global Regex imports and replacing global, character or preset Regex rules. Synchronous raw-import true accepts a local draft, not a saved receipt; native publication retires this realm and requires fresh review. Editing rules does not grant character or preset Regex execution permissions.")}</p>
      <label className="check-field"><input type="checkbox" checked={allowAudio} disabled={busy || Boolean(active) || !allowData || !inspection.availableCapabilities.includes("audio")} onChange={event => { setAllowAudio(event.target.checked); setConfirmed(false); }}/>{t("Allow selected-chat audio settings, playlist changes and commands through the native audio player (requires account-data approval).")}</label>
      <p className="resource-help">{t("Audio is off by default. Commands require an explicitly connected native player and wait for acknowledgement; missing players reject, and uncertain commands are never replayed. Playlist edits require fresh review before execution continues.")}</p>
      {!allowData && inspection.requiredCapabilities.includes("data") && <p className="resource-warning">{t("This package initializes account-backed host modules before its entry can run. Account-data approval is required; it will not be added automatically.")}</p>}
      <label className="check-field"><input type="checkbox" checked={allowPersonaAuto} disabled={busy || Boolean(active) || !allowData || !inspection.availableCapabilities.includes("persona-auto")} onChange={event => { setAllowPersonaAuto(event.target.checked); setConfirmed(false); }}/>{t("Allow automatic source Persona selection on chat load, including missing-avatar repair, connection choices, automatic chat locks and pristine greeting refresh (requires account-data approval).")}</label>
      <p className="resource-help">{t("Automatic Persona selection is off by default. It can update account Persona settings and the selected chat without a provider request. Group reload uses only the approved chat attachment. New greeting text requires fresh code review unless live chat is also approved. Interrupted or stale decisions are not replayed. Native chat navigation remains read-only.")}</p>
      <label className="check-field"><input type="checkbox" checked={allowFiles} disabled={busy || Boolean(active) || !allowData || !inspection.availableCapabilities.includes("files")} onChange={event => { setAllowFiles(event.target.checked); setConfirmed(false); }}/>{t("Allow uploading and replacing account files, deleting account files or media, and listing gallery folders by name (requires account-data approval). /send attaches pending files to the saved user message.")}</label>
      <p className="resource-help">{t("Approved scripts can convert files to text and add, disable, replace or delete global, character and chat Data Bank files. A failed replacement can leave the old file deleted or the new file unlinked.")}</p>
      <label className="check-field"><input type="checkbox" checked={allowDownloads} disabled={busy || Boolean(active) || !inspection.availableCapabilities.includes("downloads")} onChange={event => { setAllowDownloads(event.target.checked); setConfirmed(false); }}/>{t("Allow browser downloads to this device (separate from account file changes; browser policy may still block downloads).")}</label>
      <label className="check-field"><input type="checkbox" checked={allowGeneration} disabled={busy || Boolean(active) || !allowData || !inspection.availableCapabilities.includes("generation")} onChange={event => { setAllowGeneration(event.target.checked); if (!event.target.checked) setAllowSend(false); setConfirmed(false); }}/>{t("Allow managed generation using saved connections and shared prompt injection (may incur provider charges; requires account-data approval).")}</label>
      <p className="resource-help">{t("Managed generation is off by default and separate from browser networking. It does not by itself authorize source QuickReply sends or ordinary source provider requests. Completed or uncertain outcomes are retained in the native generation journal; lost replies are not automatically replayed. Per-request inject filters and persistent injectPrompts/uninjectPrompts registrations are supported. Persistent registrations also affect ordinary HTTP generation in the same selected character/chat; prompt collection waits for pending registrations and filters. Destroying the realm removes its registrations.")}</p>
      <label className="check-field"><input type="checkbox" checked={allowSend} disabled={busy || Boolean(active) || !allowData || !allowGeneration || !inspection.availableCapabilities.includes("send")} onChange={event => { setAllowSend(event.target.checked); setConfirmed(false); }}/>{t("Allow source QuickReply sends and ordinary source generation with separate per-request confirmation (requires account-data and managed-generation approval; may incur provider charges).")}</label>
      <p className="resource-help">{t("Source QuickReply sends are off by default. They use source Generate hooks and command preprocessing, then separately confirm the final literal input before provider dispatch. Pending text attachments use the shared source picker and require file approval. Cancellation or upload failure preserves the unconsumed draft and selection; replacement drafts are never cleared. Live chat approval determines whether committed transcript changes can continue in this realm or require fresh review.")}</p>
      <p className="resource-help">{t("Ordinary source generation also requires this approval, then a fresh parent-owned confirmation for every provider request. That confirmation shows the exact literal input, target, generation kind and recovery IDs. It keeps the source realm and its settings and lifecycle callbacks active; source cancellation can still prevent dispatch after authorization. A cancelled viewer that never reaches provider consent needs no send approval. Lost decisions are not replayed.")}</p>
      <label className="check-field"><input type="checkbox" checked={allowLiveChat} disabled={busy || Boolean(active) || !allowData || !inspection.availableCapabilities.includes("live-chat")} onChange={event => { setAllowLiveChat(event.target.checked); setConfirmed(false); }}/>{t("Allow live chat: render /send, /sendas, /sys, /nar and /comment messages and chat return values, change the narrator name with /sysname, update the pick seed with /reroll-pick, edit reasoning with /reasoning-set, change names and roles with /message-name and /message-role, exclude or include messages with /hide and /unhide, sync user attribution with /persona-sync, delete messages with /cut, /del and /delname, add, select or delete last-message swipes and continue script callbacks (requires account data). Separate approvals are needed for private generation drafts, generated replies, /sysgen, automatic Persona greetings and attachment removal.")}</label>
      <p className="resource-warning">{t("Live chat is off by default. New messages and private normal, regenerate, continue or swipe drafts may execute code without per-message review. A verified ordinary character generation save updates the source chat and lets callbacks and later generations continue. Each provider request still needs separate parent confirmation. Failed or cancelled drafts roll back without saving their messages; failed post-save presentation retains the committed result without replay. Confirmed attachment removal may continue source callbacks. Media file deletion can precede chat save; interrupted sequences are not replayed. Approved networking may expose permitted account data. Other transcript edits or deletions still require fresh review.")}</p>
      {!allowLiveChat && <p className="resource-help">{t("With live chat off, transcript changes retire this browser realm and require a fresh review before execution resumes.")}</p>}
      <label className="check-field"><input type="checkbox" checked={confirmed} disabled={busy || Boolean(active)} onChange={event => setConfirmed(event.target.checked)}/>{t("I inspected this exact package, script plan and rendered chat HTML and approve browser execution.")}</label>
      <button type="button" className="secondary-btn" disabled={busy || !confirmed || !allowNetwork || !capabilitiesComplete || !capabilityDependenciesComplete || Boolean(active) || unresolved} onClick={() => void approve()}>{t("Approve exact browser code")}</button>
    </div>}
    {error && <p className="resource-warning" role="alert">{error}</p>}
    {personaReview && !active && <SavedPersonas api={api} review={personaReview} />}
    {notice && <p className="resource-help" role="status">{notice}</p>}
    {generationConsentPrompt && <SourceBrowserGenerationConsentDialog key={JSON.stringify([generationConsentPrompt.invocationId, generationConsentPrompt.callbackId])} prompt={generationConsentPrompt}
      onConfirm={() => current.current?.generationConsent?.confirm(generationConsentPrompt.invocationId, generationConsentPrompt.callbackId)}
      onCancel={() => current.current?.generationConsent?.cancel(generationConsentPrompt.invocationId, generationConsentPrompt.callbackId)}/>}
    <div ref={surface}/>
  </section>;
}
