"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createApiClient, ApiError, activeConnectionBase, type ChatMessage } from "@/lib/api";
import { createExtensionPromptCollector, type ExtensionPromptSourceRegistrar } from "@/lib/extension-prompts";
import { createExtensionChatPrinter, createExtensionSendButtons, extensionGenerationState, type ExtensionChatPrinter } from "@/lib/extension-chat";
import { createNativeDisplayRegistry, createTavernHelperDisplayController, type NativeDisplayCommand, type NativeDisplayState, type TavernHelperDisplayController } from "@/lib/tavern-helper-display";
import { createNativeRenderedEvents, type NativeRenderedEvents } from "@/lib/tavern-helper-rendered-events";
import { validateTavernHelperVariables } from "@/lib/tavern-helper";
import { GenerationCitations } from "./generation-citations";
import { MessageContent } from "./message-content";
import { chatPath, chatQuery, enabled, encode, listPending, messageOf, pendingKey, pretty, terminal, type Capabilities, type Data, type PendingGeneration, type Target } from "@/lib/workspace";
import { createPersonaContextController, personaContextPriority, personaContextReasonLabels, type PersonaContext, type PersonaContextSelection } from "@/lib/persona-context";
import { useI18n } from "@/lib/i18n";
import { DocumentEditor, Notice, useDraftGuard } from "./document-editor";
import { ConversationWorldEditor, type WorldEditorReload } from "./resource-library";
import { ExtensionsPanel } from "./extensions-panel";
import { TavernHelperQuickReplyAutomation } from "./tavern-helper-quick-reply-automation";
import { loadNativeQuickReplyButtons, executeNativeQuickReply, type NativeQuickReplyButtonsDocument } from "@/lib/tavern-helper-quick-reply-settings";
import { TavernHelperComposerButtons } from "./tavern-helper-composer-buttons";

type Page = { messages: ChatMessage[]; total: number; hasMore: boolean; revision?: string; headerPresent?: boolean; formattingPolicy?: string; views?: { index: number; display?: string; displayReasoning?: string; html?: string; reasoningHtml?: string }[]; warnings?: string[]; printTicket?: object };
type Anchor = { before?: number; after?: number; limit?: number };
type RevealPage = { messageId: number; revision: string; headerPresent: boolean; epoch: string; anchor: Anchor };
type PrintPage = RevealPage | { anchor: Anchor; scroll: "none" | "start" | "end" };
type PromptOrder = { revision: string; prompts: { identifier: string; name?: string; role?: string; content?: string }[]; order: { identifier: string; enabled: boolean }[] };
type PromptSnapshot = { entries: (PromptOrder["prompts"][number] & { enabled: boolean })[]; messages?: number };
// Keep source messages in state so locale changes only affect rendering, never lifecycle hooks.
type LocalText = string | { source: string; values?: Record<string, string | number>; detail?: LocalText };
class ConversationError extends Error {
  constructor(readonly text: Exclude<LocalText, string>) { super(text.source); }
}
const textOf = (error: unknown): LocalText => {
  if (error instanceof ConversationError) return error.text;
  const source = messageOf(error);
  // The API's synthesized HTTP fallback includes a status; retain it as interpolation.
  if (error instanceof ApiError && source === `Request failed (${error.status})`) return { source: "Request failed ({status})", values: { status: error.status } };
  return source;
};

const newest = Number.MAX_SAFE_INTEGER;
const KEYS = { sampling: ["overrides"], variables: ["variables"], world: ["name"] };

export function Conversation({ target, capabilities, handle, onDirtyChange }: { target: Target; capabilities: Capabilities; handle: string; onDirtyChange: (dirty: boolean) => void }) {
  const { t } = useI18n();
  const translate = (text: LocalText): string => typeof text === "string" ? t(text) : t(text.source, { ...text.values, ...(text.detail === undefined ? {} : { error: translate(text.detail) }) });
  const [api] = useState(createApiClient);
  const [personaController] = useState(() => createPersonaContextController(api));
  const [personaContext, setPersonaContext] = useState<PersonaContext | null>(null), [personaChoice, setPersonaChoice] = useState("");
  const [personaBusy, setPersonaBusy] = useState(false), [personaUncertain, setPersonaUncertain] = useState(false), [personaError, setPersonaError] = useState(""), [personaApplied, setPersonaApplied] = useState(false);
  const personaAbort = useRef<AbortController | null>(null);
  const [chats, setChats] = useState<Data[]>([]), [chatId, setChatId] = useState("");
  const chatPicker = useRef<HTMLElement>(null), chatListRead = useRef(0);
  const [toolbarHidden, setToolbarHidden] = useState(false);
  const [promptSnapshot, setPromptSnapshot] = useState<PromptSnapshot | null>(null);
  const promptPanel = useRef<HTMLDetailsElement>(null);
  const worldEditor = useRef<WorldEditorReload>(null);
  const [worldDirty, setWorldDirty] = useState(false);
  const [groupRevision, setGroupRevision] = useState("");
  const [page, setPage] = useState<Page | null>(null), [pageVersion, setPageVersion] = useState(0);
  const anchor = useRef<Anchor>({ before: newest });
  const [rendered, setRendered] = useState(false), [draft, setDraft] = useState(""), [type, setType] = useState("normal");
  const [edit, setEdit] = useState<{ message: ChatMessage; text: string } | null>(null);
  const [tab, setTab] = useState("messages"), [editorDirty, setEditorDirty] = useState(false);
  const [messageVariablesIndex, setMessageVariablesIndex] = useState<number | null>(null);
  const [showExtensions, setShowExtensions] = useState(false), [extensionDirty, setExtensionDirty] = useState(false), [extensionEpoch, setExtensionEpoch] = useState(0);
  const [busy, setBusy] = useState(false), [error, setError] = useState<LocalText>(""), [message, setMessage] = useState<LocalText>("");
  const [preview, setPreview] = useState<Data | null>(null), [member, setMember] = useState(target.members?.[0]?.replace(/\.png$/, "") ?? "");
  const [records, setRecords] = useState<Data[]>([]), [nextRecord, setNextRecord] = useState<string | null>(null);
  const [record, setRecord] = useState<Data | null>(null), [watch, setWatch] = useState<string | null>(null), [reviewed, setReviewed] = useState("");
  const [pending, setPending] = useState<PendingGeneration[]>([]), [unresolved, setUnresolved] = useState(true), [inspectedMissing, setInspectedMissing] = useState("");
  const [lookupId, setLookupId] = useState("");
  const [submittingGeneration, setSubmittingGeneration] = useState(false);
  const [quickReplyButtons, setQuickReplyButtons] = useState<NativeQuickReplyButtonsDocument | null>(null);
  const [quickReplyBusy, setQuickReplyBusy] = useState(false), [quickReplyError, setQuickReplyError] = useState("");
  const epoch = useRef(0), posting = useRef(false), quickReplyRead = useRef(0);
  const pageRead = useRef(0), rows = useRef<HTMLDivElement>(null), composerInput = useRef<HTMLTextAreaElement>(null);
  const nativeSend = useRef<{ check(generationType: "normal" | "continue"): void; admit(value: string, signal: AbortSignal, assertActive: () => void, generationType: "normal" | "continue"): Promise<string> } | null>(null);
  const renderedEvents = useRef<NativeRenderedEvents | null>(null);
  const [displayRegistry] = useState(() => createNativeDisplayRegistry(() => rows.current, {
    getInput: () => composerInput.current,
    write: value => { setDraft(value); setPreview(null); },
    hideSwipeButtons: (signal, hideCounters) => {
      const controls = swipeControls.current;
      if (!controls) throw Error("The selected conversation controls are unavailable.");
      controls.buttons.setEnabled(false, signal);
      if (hideCounters) controls.counters.setEnabled(false, signal);
    },
    setSendButtonsEnabled: (enabled, signal, generationId) => {
      if (!sendButtons.current) throw Error("The selected conversation controls are unavailable.");
      sendButtons.current.setEnabled(enabled, signal);
      if (!enabled && generationId) {
        setNativeControlStops(previous => new Map(previous).set(signal, generationId));
        signal.addEventListener("abort", () => setNativeControlStops(previous => { const next = new Map(previous); next.delete(signal); return next; }), { once: true });
      }
    },
    send: (value, signal, assertActive, generationType) => {
      if (!nativeSend.current) throw Error("The selected conversation generation controls are unavailable.");
      return nativeSend.current.admit(value, signal, assertActive, generationType);
    },
  }));
  const displayController = useRef<TavernHelperDisplayController | null>(null);
  const [displayState, setDisplayState] = useState<NativeDisplayState>({ status: "disconnected", error: "" });
  useLayoutEffect(() => { setPromptSnapshot(null); }, [page, member, displayState.status]);
  const printer = useRef<ExtensionChatPrinter<PrintPage> | null>(null);
  const promptCollector = useRef<ReturnType<typeof createExtensionPromptCollector> | null>(null);
  const sendButtons = useRef<ReturnType<typeof createExtensionSendButtons> | null>(null);
  const swipeControls = useRef<{ buttons: ReturnType<typeof createExtensionSendButtons>; counters: ReturnType<typeof createExtensionSendButtons> } | null>(null);
  const [swipesHidden, setSwipesHidden] = useState(false);
  const [countersHidden, setCountersHidden] = useState(false);
  const [extensionSendingDisabled, setExtensionSendingDisabled] = useState(false);
  const [nativeControlStops, setNativeControlStops] = useState<Map<AbortSignal, string>>(() => new Map());
  const editing = useRef(false);
  const setAnchor = (next: Anchor) => { renderedEvents.current?.cancel(); printer.current?.cancel(); pageRead.current++; anchor.current = next; setPageVersion(version => version + 1); };
  const dirty = Boolean(draft || edit || editorDirty || extensionDirty || worldDirty);
  useDraftGuard(dirty, onDirtyChange);
  const discard = () => !dirty || window.confirm(t("Discard the unsaved draft?"));
  const [base] = useState(activeConnectionBase);
  const group = target.kind === "group", path = chatId ? chatPath(target, chatId) : "", query = chatQuery(target);
  const extensionSelection = useMemo(() => chatId ? { kind: target.kind, id: target.id, chatId } : undefined, [target.kind, target.id, chatId]);
  const personaSelection = useMemo<PersonaContextSelection | undefined>(() => chatId ? { kind: target.kind, id: target.id, chatId } : undefined, [target.kind, target.id, chatId]);
  const personaContextEnabled = capabilities.resources?.personaContext === true;
  const extensionGeneration = useMemo(() => extensionGenerationState(group, submittingGeneration,
    [...records, ...(record ? [record] : [])].filter(row => row.chatId === chatId && row.targetKind === target.kind && (group || row.characterId === target.id)).map(row => ({ requestId: row.requestId, seq: row.seq, status: row.status, drained: row.drained }))), [group, submittingGeneration, records, record, chatId, target.kind, target.id]);
  const resource = (name: string) => `${path}/${name}${query ? `?${query}` : ""}`;
  const cap = (name: string) => enabled(capabilities, "resources", name);
  const gen = (name: string) => enabled(capabilities, "generation", name);
  const renderedEventScope = useMemo(() => JSON.stringify([base, handle, target.kind, target.id, chatId]), [base, handle, target.kind, target.id, chatId]);
  const renderedEventScopeRef = useRef(renderedEventScope); renderedEventScopeRef.current = renderedEventScope;
  const renderedRuntimeEnabled = cap("tavernHelperRuntime");
  const loadQuickReplies = useCallback(async () => {
    const read = ++quickReplyRead.current;
    if (!extensionSelection || !renderedRuntimeEnabled) { setQuickReplyButtons(null); setQuickReplyError(""); return; }
    try {
      const buttons = await loadNativeQuickReplyButtons(api, { [group ? "groupId" : "characterId"]: target.id, chatId });
      if (read === quickReplyRead.current) { setQuickReplyButtons(buttons); setQuickReplyError(""); }
    } catch (cause) {
      if (read === quickReplyRead.current) { setQuickReplyButtons(null); setQuickReplyError(cause instanceof Error ? cause.message : String(cause)); }
    }
  }, [api, extensionSelection, group, renderedRuntimeEnabled, target.id, chatId]);
  const onRuntimeActiveChange = useCallback((active: boolean) => {
    if (active) { void loadQuickReplies(); return; }
    quickReplyRead.current++;
    setQuickReplyButtons(null); setQuickReplyError("");
  }, [loadQuickReplies]);
  useEffect(() => { void loadQuickReplies(); }, [loadQuickReplies]);
  const renderedMessagesVisible = rendered && tab === "messages" && !edit && !editorDirty;
  useLayoutEffect(() => {
    if (!renderedRuntimeEnabled || !extensionSelection) return;
    const bound = createNativeRenderedEvents({ api, selection: extensionSelection,
      isCurrent: () => renderedEvents.current === bound && renderedEventScopeRef.current === renderedEventScope,
      onError: cause => setError(textOf(cause)),
    });
    renderedEvents.current = bound;
    return () => { bound.dispose(); if (renderedEvents.current === bound) renderedEvents.current = null; };
  }, [api, extensionSelection, renderedEventScope, renderedRuntimeEnabled]);
  useLayoutEffect(() => {
    renderedEvents.current?.committed(page, rows.current, Boolean(renderedMessagesVisible));
  }, [page, renderedMessagesVisible, renderedEventScope, renderedRuntimeEnabled]);
  const resolvePersonaContext = useCallback(async (selection: PersonaContextSelection, signal?: AbortSignal, clear = false) => {
    if (clear) { setPersonaContext(null); setPersonaChoice(""); setPersonaApplied(false); }
    setPersonaBusy(true); setPersonaUncertain(false); setPersonaError("");
    try {
      const next = await personaController.resolve(selection, signal);
      if (next) { setPersonaContext(next); setPersonaChoice(""); setPersonaApplied(false); }
      return next;
    } catch (cause) {
      if (!signal?.aborted) { setPersonaUncertain(true); setPersonaError(messageOf(cause)); }
      return null;
    } finally {
      if (!signal?.aborted) setPersonaBusy(false);
    }
  }, [personaController]);
  useEffect(() => {
    personaAbort.current?.abort();
    if (!personaContextEnabled || !personaSelection) {
      personaController.invalidate(); setPersonaContext(null); setPersonaChoice(""); setPersonaBusy(false); setPersonaUncertain(false); setPersonaError(""); setPersonaApplied(false); return;
    }
    const controller = new AbortController();
    void resolvePersonaContext(personaSelection, controller.signal, true);
    return () => { controller.abort(); personaController.invalidate(); };
  }, [personaContextEnabled, personaSelection, personaController, resolvePersonaContext]);
  useEffect(() => () => { personaAbort.current?.abort(); personaController.dispose(); }, [personaController]);
  const nativeContext = () => ({ locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, isMobile: window.matchMedia("(max-width:620px)").matches });
  const listPath = group ? `/groups/${encode(target.id)}/chats` : `/characters/${encode(target.id)}/chats`;
  const loadChats = useCallback(async (signal?: AbortSignal) => {
    const request = ++chatListRead.current;
    const result = await api<Data[]>(listPath, { signal });
    if (signal?.aborted || request !== chatListRead.current) return;
    setChats(result);
    if (group) { const doc = await api<Data>(`/groups/${encode(target.id)}`, { signal }); if (!signal?.aborted) setGroupRevision(doc.revision); }
  }, [listPath, group, target.id, api]);
  useEffect(() => { const controller = new AbortController(); setBusy(true); loadChats(controller.signal).catch(e => { if (!controller.signal.aborted) setError(textOf(e)); }).finally(() => { if (!controller.signal.aborted) setBusy(false); }); return () => controller.abort(); }, [loadChats]);

  const readPage = useCallback(async (signal?: AbortSignal, requestedAnchor = anchor.current) => {
    if (!chatId) throw Error("Select a conversation before printing messages.");
    const parameters = new URLSearchParams({ limit: "100", ...(query ? { characterId: target.id } : {}), ...Object.fromEntries(Object.entries(requestedAnchor).map(([key, value]) => [key, String(value)])) });
    return rendered ? await api<Page>(`${path}/render`, { method: "POST", signal, body: JSON.stringify({ ...(group ? {} : { characterId: target.id }), limit: 100, ...requestedAnchor, nativeContext: nativeContext() }) }) : await api<Page>(`${path}?${parameters}`, { signal });
  }, [chatId, query, target.id, rendered, group, path, api]);
  const loadPage = useCallback(async (signal?: AbortSignal, completedGeneration?: Data) => {
    if (!chatId) return;
    printer.current?.cancel();
    const producer = renderedEvents.current; producer?.invalidatePublication();
    const request = ++pageRead.current;
    const next = await readPage(signal, completedGeneration ? { before: newest } : anchor.current);
    if (!signal?.aborted && request === pageRead.current) {
      if (completedGeneration) { anchor.current = { before: newest }; producer?.completed(completedGeneration, next); }
      setPage(next);
    } else if (completedGeneration) producer?.cancel();
  }, [chatId, readPage]);
  useLayoutEffect(() => {
    if (!chatId) return;
    const assertRevealView = (reveal: RevealPage) => {
      const view = displayRegistry.getView();
      if (editing.current || !view || view.epoch !== reveal.epoch || view.revision !== reveal.revision || view.headerPresent !== reveal.headerPresent) throw Error("The transcript view changed before message reveal completed.");
    };
    const bound = createExtensionChatPrinter<Page, PrintPage>({
      read: async (signal, requestPage) => {
        const reveal = requestPage && "messageId" in requestPage ? requestPage : undefined;
        if (reveal) assertRevealView(reveal);
        const request = ++pageRead.current;
        const next = await readPage(signal, requestPage?.anchor ?? { before: newest });
        if (signal.aborted || request !== pageRead.current) throw Error("The transcript read was replaced or aborted.");
        if (reveal) {
          assertRevealView(reveal);
          const index = reveal.messageId + (reveal.headerPresent ? 1 : 0);
          if (next.revision !== reveal.revision || next.headerPresent !== reveal.headerPresent || !next.messages.some(row => row.index === index && typeof row.mes === "string")) throw Error("The requested message no longer belongs to the admitted transcript.");
        }
        return next;
      },
      publish: (next, ticket, request) => {
        if (request && "messageId" in request) assertRevealView(request);
        anchor.current = request?.anchor ?? { before: newest };
        setPage({ ...next, printTicket: ticket });
      },
      scroll: request => {
        if (request && "messageId" in request) {
          const reveal = request;
          const view = displayRegistry.getView();
          if (editing.current || !view || view.epoch === reveal.epoch || view.revision !== reveal.revision || view.headerPresent !== reveal.headerPresent || !view.nodes.some(node => node.messageId === reveal.messageId)) throw Error("The requested message was not committed to the native display.");
          return;
        }
        if (!rows.current) throw Error("The transcript is no longer visible.");
        if (request?.scroll !== "none") (rows.current.lastElementChild ?? rows.current).scrollIntoView({ block: request?.scroll ?? "end" });
      },
    });
    printer.current = bound;
    return () => { bound.dispose(); if (printer.current === bound) printer.current = null; };
  }, [chatId, readPage, displayRegistry]);
  useLayoutEffect(() => {
    editing.current = Boolean(edit || editorDirty || tab === "messageVariables");
    if (editing.current) printer.current?.cancel("Finish editing the chat before printing messages.");
  }, [edit, editorDirty, tab]);
  const displayMode = rendered && tab === "messages" && !edit && !editorDirty && cap("tavernHelperDisplayTransport");
  const displayAvailable = Boolean(displayMode && extensionSelection && page && /^[a-f0-9]{64}$/.test(page.revision ?? "") && typeof page.headerPresent === "boolean");
  const displayViews = useMemo(() => new Map(page?.views?.map(view => [view.index, view])), [page]);
  useLayoutEffect(() => {
    if (!displayAvailable || !page || !extensionSelection || !rows.current) {
      displayRegistry.invalidate();
      if (displayController.current) { displayController.current.dispose(); displayController.current = null; }
      return;
    }
    try {
      displayRegistry.publish({ selection: extensionSelection, revision: page.revision!, headerPresent: page.headerPresent!, nodes: Array.from(rows.current.querySelectorAll<HTMLElement>(".message-text[data-display-index]"), element => ({ index: Number(element.dataset.displayIndex), element })) });
    } catch (cause) {
      displayRegistry.invalidate();
      displayController.current?.dispose(); displayController.current = null;
      setDisplayState({ status: "disconnected", error: messageOf(cause) });
    }
  }, [displayAvailable, displayRegistry, page, extensionSelection]);
  useLayoutEffect(() => () => {
    const bound = displayController.current; displayController.current = null;
    bound?.dispose(); displayRegistry.invalidate();
  }, [displayRegistry]);
  useLayoutEffect(() => { if (page?.printTicket) printer.current?.committed(page.printTicket); }, [page]);
  const printMessages = useCallback((signal?: AbortSignal, print?: NativeDisplayCommand["print"]) => {
    if (editing.current) return Promise.reject(Error("Finish editing the chat before printing messages."));
    const request = print && { anchor: { before: newest, limit: print.limit }, scroll: print.scroll };
    return printer.current?.printMessages(signal, request) ?? Promise.reject(Error("The selected conversation renderer is unavailable."));
  }, []);
  const revealMessage = useCallback((messageId: number, signal: AbortSignal, history?: "keep" | "top"): Promise<void> => {
    const view = displayRegistry.getView();
    if (editing.current || !view || !Number.isInteger(messageId) || messageId < 0 || messageId > 10_000) return Promise.reject(Error("The selected conversation cannot reveal this message."));
    const index = messageId + (view.headerPresent ? 1 : 0);
    let requestedAnchor: Anchor = index === 0 ? { before: 100 } : { after: index - 1 };
    if (history) {
      const last = view.nodes.length ? Math.max(...view.nodes.map(node => node.index)) : (page?.total ?? 0) - 1;
      const limit = last - index + 1;
      if (limit < 1 || limit > 500) return Promise.reject(Error("History loading exceeds the visible page limit."));
      requestedAnchor = { before: last + 1, limit };
    }
    return printer.current?.printMessages(signal, { messageId, revision: view.revision, headerPresent: view.headerPresent, epoch: view.epoch, anchor: requestedAnchor }) ?? Promise.reject(Error("The selected conversation renderer is unavailable."));
  }, [displayRegistry, page?.total]);
  // The controller outlives individual renders. Check the latest preview member and busy state at each boundary.
  const promptReady = useRef<{ available: boolean; preview: boolean; member: string } | null>(null);
  useLayoutEffect(() => {
    promptReady.current = {
      available: cap("promptManager") && !busy && !watch && !submittingGeneration && !extensionDirty && !editorDirty && !edit,
      preview: !personaBusy && !personaUncertain && (!personaContext?.needsApply || personaApplied) && (group ? cap("groupChatPreview") && !!member : gen("preview")),
      member,
    };
  });
  const renderPromptManager = async (preview: boolean, owner: AbortSignal, check: () => void) => {
    const signal = AbortSignal.any([owner, AbortSignal.timeout(6500)]);
    const characterId = group ? promptReady.current?.member : target.id;
    const guard = () => {
      check();
      signal.throwIfAborted();
      const ready = promptReady.current;
      if (!ready?.available || posting.current || (preview && (!ready.preview || (group && ready.member !== characterId)))) throw Error("Prompt Manager is unavailable for this conversation.");
    };
    guard();
    const config = await api<PromptOrder>("/prompt-manager", { signal });
    guard();
    let messages: number | undefined;
    if (preview) {
      const extensionPrompts = await captureExtensionPrompts();
      guard();
      const result = await api<{ messages: unknown[] }>(group ? `${path}/preview` : "/generations/preview", {
        method: "POST", signal, body: JSON.stringify({ characterId, chatId, type: "normal", input: "", nativeContext: nativeContext(), ...extensionPrompts }),
      });
      guard();
      if (!Array.isArray(result.messages)) throw Error("Invalid prompt preview.");
      messages = result.messages.length;
      const latest = await api<PromptOrder>("/prompt-manager", { signal });
      guard();
      if (!config.revision || config.revision !== latest.revision) throw Error("Prompt order changed during preview.");
    }
    const byId = new Map(config.prompts.map(prompt => [prompt.identifier, prompt]));
    const entries = config.order.map(({ identifier, enabled }) => {
      const prompt = byId.get(identifier);
      if (!prompt || typeof enabled !== "boolean") throw Error("Invalid prompt order.");
      return { identifier, name: prompt.name, role: prompt.role, content: prompt.content, enabled };
    });
    flushSync(() => setPromptSnapshot({ entries, messages }));
    guard();
    if (!promptPanel.current?.isConnected) throw Error("Prompt Manager is not mounted.");
    promptPanel.current.open = true;
  };
  const navigateDisplay = async (action: "togglePanels" | "showChatManager" | "renderPromptManager" | "previewPromptManager", signal: AbortSignal, assertCurrent: () => void) => {
    const picker = chatPicker.current;
    const check = () => {
      assertCurrent();
      if (!picker?.isConnected || picker !== chatPicker.current || picker.closest("[inert]") || document.querySelector("dialog[open]")) throw Error("Conversation navigation is unavailable.");
    };
    check();
    if (action === "renderPromptManager" || action === "previewPromptManager") return renderPromptManager(action === "previewPromptManager", signal, check);
    if (action === "togglePanels") {
      flushSync(() => setToolbarHidden(hidden => !hidden));
      return;
    }
    if (picker?.getAttribute("aria-busy") === "true") throw Error("The chat list is busy.");
    const request = ++chatListRead.current;
    const next = await api<Data[]>(listPath, { signal });
    check();
    if (request !== chatListRead.current || picker?.getAttribute("aria-busy") === "true" || !next.some(chat => chat.id === chatId && !chat.missing)) throw Error("The selected chat list changed.");
    flushSync(() => setChats(next));
    check();
    const selected = picker?.querySelector<HTMLButtonElement>(".preset-item.selected:not(:disabled)");
    if (!selected) throw Error("The selected chat is unavailable.");
    selected.scrollIntoView({ block: "center", inline: "nearest" });
    selected.focus({ preventScroll: true });
    if (document.activeElement !== selected) throw Error("The chat list did not receive focus.");
  };
  const connectNativeDisplay = async () => {
    if (!displayAvailable || !extensionSelection || displayController.current?.getState().status === "connected" || displayController.current?.getState().status === "connecting") return;
    const bound = createTavernHelperDisplayController({ api, selection: extensionSelection, registry: displayRegistry, onRefresh: printMessages, onReveal: revealMessage, onNavigate: navigateDisplay, onReloadEditor: async (editor, signal, check) => {
      const reload = worldEditor.current;
      if (!reload) throw Error("The World Info editor is unavailable.");
      return reload(editor, signal, () => {
        check();
        if (reload !== worldEditor.current) throw Error("World Info editor changed while loading.");
      });
    }, onState: next => { if (displayController.current !== bound) return; if (next.status !== "connected") setToolbarHidden(false); setDisplayState(next); } });
    displayController.current = bound;
    try { await bound.connect(); } catch { /* The controller publishes failure without reconnecting or replaying. */ }
  };
  useLayoutEffect(() => {
    if (!chatId) return;
    const bound = createExtensionSendButtons(setExtensionSendingDisabled);
    sendButtons.current = bound;
    const controls = { buttons: createExtensionSendButtons(setSwipesHidden), counters: createExtensionSendButtons(setCountersHidden) };
    swipeControls.current = controls;
    return () => {
      bound.dispose(); controls.buttons.dispose(); controls.counters.dispose();
      if (swipeControls.current === controls) swipeControls.current = null;
      if (sendButtons.current === bound) sendButtons.current = null;
    };
  }, [chatId]);
  const setSendButtonsEnabled = useCallback((enabled: boolean, signal: AbortSignal) => {
    if (!sendButtons.current) throw Error("The selected conversation controls are unavailable.");
    sendButtons.current.setEnabled(enabled, signal);
  }, []);

  useLayoutEffect(() => {
    const bound = createExtensionPromptCollector(); promptCollector.current = bound;
    return () => { bound.dispose(); if (promptCollector.current === bound) promptCollector.current = null; };
  }, [chatId, target.id, target.kind]);
  const registerPromptSource = useCallback<ExtensionPromptSourceRegistrar>((read, lifetime) => {
    if (!promptCollector.current) throw Error("The selected conversation prompt collector is unavailable.");
    promptCollector.current.register(read, lifetime);
  }, []);
  const captureExtensionPrompts = async () => {
    if (!cap("clientExtensionPrompts")) return {};
    const bound = promptCollector.current, captured = epoch.current;
    if (!bound) throw Error("The selected conversation prompt collector is unavailable.");
    const snapshot = await bound.collect();
    if (bound !== promptCollector.current || captured !== epoch.current) throw Error("The selected conversation changed during extension prompt capture.");
    return Object.keys(snapshot).length ? { extensionPrompts: snapshot } : {};
  };

  const refreshOutcomes = useCallback(async (signal?: AbortSignal) => {
    if (!chatId) return;
    const params = new URLSearchParams({ characterId: target.id, chatId, targetKind: target.kind, limit: "20" });
    const [history, blocking] = await Promise.all([api<Data>(`/generations?${params}`, { signal }), api<Data>(`/generations?${params}&unresolvedOnly=true`, { signal })]);
    if (signal?.aborted) return;
    const saved = listPending(localStorage, base, handle, target, chatId);
    setRecords(history.generations); setNextRecord(history.nextBefore); setUnresolved(blocking.generations.length > 0);
    setPending(saved);
  }, [chatId, target, base, handle, api]);
  const applyPersonaContext = async () => {
    const current = personaContext, selection = personaSelection;
    if (!current || !selection || personaApplied || extensionDirty || (current.reason === "choice" && !personaChoice)) return;
    personaAbort.current?.abort();
    const controller = new AbortController(); personaAbort.current = controller;
    setPersonaBusy(true); setPersonaUncertain(false); setPersonaError("");
    try {
      const personaId = current.reason === "choice" ? (personaChoice === "none" ? "" : personaChoice.slice("persona:".length)) : undefined;
      const result = await personaController.activate(selection, current.revision, personaId, controller.signal);
      if (!result || controller.signal.aborted) return;
      setPersonaContext(result.context); setPersonaApplied(true); setPersonaChoice(""); setShowExtensions(false); setExtensionDirty(false); setExtensionEpoch(value => value + 1);
      setMessage("Persona context applied.");
      await Promise.all([loadPage(controller.signal), refreshOutcomes(controller.signal)]);
    } catch (cause) {
      if (!controller.signal.aborted) { setPersonaUncertain(true); setPersonaError(messageOf(cause)); }
    } finally {
      if (!controller.signal.aborted) setPersonaBusy(false);
    }
  };
  useEffect(() => {
    const controller = new AbortController(); epoch.current++; setBusy(true); setUnresolved(true);
    Promise.all([loadPage(controller.signal), chatId && gen("discovery") ? refreshOutcomes(controller.signal) : Promise.resolve().then(() => setUnresolved(false))]).catch(e => { if (!controller.signal.aborted) setError(textOf(e)); }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadPage, refreshOutcomes, pageVersion]);

  const forgetCompleted = (next: Data) => {
    if (terminal(next.status) && next.drained === true && (next.acknowledged === true || next.status === "done")) {
      localStorage.removeItem(pendingKey(base, handle, { clientRequestId: next.clientRequestId }));
      setPending(listPending(localStorage, base, handle, target, chatId));
    }
  };
  useEffect(() => {
    if (!watch) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<Data>(`/generations/${encode(watch)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setRecord(next);
        if (terminal(next.status) && next.drained === true) {
          forgetCompleted(next);
          setMessage(next.status === "done" ? next.committed ? "Generation complete." : "Quiet completion — no transcript row was committed." : "Generation stopped. Inspect the exact outcome before sending again.");
          await Promise.all([loadPage(controller.signal, next), refreshOutcomes(controller.signal)]);
          if (!controller.signal.aborted) setWatch(null);
        } else timer = setTimeout(() => void poll(), 1200);
      } catch (e) { if (!controller.signal.aborted) { renderedEvents.current?.cancel(); setWatch(null); setError({ source: "{error} Observation stopped. Inspect the saved caller ID; no request was replayed.", detail: textOf(e) }); } }
    };
    void poll(); return () => { controller.abort(); clearTimeout(timer); };
    // Snapshot polling is an observation channel. Closing it never cancels or resubmits a generation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watch, loadPage, refreshOutcomes]);

  const run = async (action: () => Promise<void>) => { const current = epoch.current; setBusy(true); setError(""); setMessage(""); try { await action(); } catch (e) { if (current === epoch.current) setError({ source: "{error} Inspect current state before retrying; your draft has been kept.", detail: textOf(e) }); } finally { if (current === epoch.current) setBusy(false); } };
  const chooseChat = (id: string, confirmed = false) => { if (posting.current || (!confirmed && !discard())) return; renderedEvents.current?.cancel(); printer.current?.cancel(); setPage(null); setShowExtensions(false); setExtensionDirty(false); setEditorDirty(false); setMessageVariablesIndex(null); setChatId(id); setWatch(null); setRecord(null); setReviewed(""); setDraft(""); setEdit(null); setPreview(null); setPending([]); setError(""); setMessage(""); setInspectedMissing(""); setAnchor({ before: newest }); setTab("messages"); };
  const create = () => run(async () => {
    if (personaBusy || personaUncertain || (personaContext?.needsApply === true && !personaApplied)) throw new Error("Persona context is not confirmed. Reload Persona context before changing chats.");
    if (!discard()) return;
    const id = `chat-${crypto.randomUUID()}`;
    try { const created = await api<Data>(listPath, { method: "POST", body: JSON.stringify({ chatId: id, ...(group ? { expectedRevision: groupRevision } : { nativeContext: nativeContext() }) }) }); await loadChats(); chooseChat(id, true); if (created.warnings) setMessage({ source: "Greeting warnings: {warnings}", values: { warnings: pretty(created.warnings) } }); }
    catch (e) { throw new ConversationError({ source: "{error} Creation ID: {id}. Reload the chat list and inspect variables before creating another chat.", values: { id }, detail: textOf(e) }); }
  });
  const rename = () => run(async () => { if (personaBusy || personaUncertain || (personaContext?.needsApply === true && !personaApplied)) throw new Error("Persona context is not confirmed. Reload Persona context before changing chats."); const nextId = window.prompt(t("New chat ID"), chatId); if (!nextId || nextId === chatId) return; await api(path, { method: "PATCH", body: JSON.stringify({ characterId: target.id, newChatId: nextId }) }); await loadChats(); chooseChat(nextId); });
  const deleteChat = () => run(async () => { if (personaBusy || personaUncertain || (personaContext?.needsApply === true && !personaApplied)) throw new Error("Persona context is not confirmed. Reload Persona context before changing chats."); if (!window.confirm(t("Delete chat {chatId}? This cannot be undone.", { chatId }))) return; const result = await api<Data>(`${path}?${group ? `expectedRevision=${encode(groupRevision)}` : query}`, { method: "DELETE" }); if (group) setGroupRevision(result.revision); chooseChat(""); await loadChats(); });
  const personaGenerationGuard = () => { if (personaBusy || personaUncertain || (personaContext?.needsApply === true && !personaApplied)) throw new Error("Persona context is not confirmed. Reload Persona context before generating or sending."); };
  const previewGeneration = () => run(async () => { personaGenerationGuard(); setPreview(null); const extensionPrompts = await captureExtensionPrompts(); setPreview(await api<Data>(group ? `${path}/preview` : "/generations/preview", { method: "POST", body: JSON.stringify({ characterId: group ? member : target.id, chatId, type, input: ["normal", "quiet"].includes(type) ? draft : "", nativeContext: nativeContext(), ...extensionPrompts }) })); });
  const admitGeneration = async (generationType: string, input: string, beforeAdmission?: () => void): Promise<string> => {
    personaGenerationGuard();
    if (sendButtons.current?.isDisabled()) throw new Error("An extension has disabled sending and reply alternatives.");
    if (posting.current || watch || unresolved || pending.length) throw new Error("Resolve or inspect pending work before admitting another generation.");
    const admittedEpoch = epoch.current;
    beforeAdmission?.();
    posting.current = true;
    let clientRequestId: string | undefined;
    try {
      const extensionPrompts = await captureExtensionPrompts();
      const producer = renderedMessagesVisible && renderedRuntimeEnabled ? renderedEvents.current : null;
      const renderCapture = await producer?.capture(generationType, input, signal => readPage(signal, { before: newest })) ?? null;
      if (admittedEpoch !== epoch.current) throw new Error("The selected conversation changed during generation preparation.");
      beforeAdmission?.();
      if (sendButtons.current?.isDisabled()) throw new Error("An extension has disabled sending and reply alternatives.");
      const key = `st-client-${crypto.randomUUID()}`;
      const local: PendingGeneration = { clientRequestId: key, characterId: target.id, chatId, targetKind: target.kind };
      // Capture filters before durable admission. A capture failure sends no POST.
      localStorage.setItem(pendingKey(base, handle, local), JSON.stringify(local)); setPending(previous => [...previous, local]);
      clientRequestId = key; setSubmittingGeneration(true);
      const accepted = await api<Data>(group ? `${path}/generations` : "/generations", { method: "POST", body: JSON.stringify({ characterId: target.id, chatId, clientRequestId, type: generationType, input, nativeContext: nativeContext(), ...extensionPrompts }) });
      try { localStorage.setItem(pendingKey(base, handle, local), JSON.stringify({ ...local, requestId: accepted.requestId })); } catch { /* Keep observing the accepted request. */ }
      producer?.admitted(renderCapture, accepted);
      setDraft(""); setPreview(null); setUnresolved(true); setWatch(accepted.requestId); setRecord({ ...accepted, clientRequestId, characterId: target.id, chatId, targetKind: target.kind });
      return accepted.requestId;
    } catch (e) {
      renderedEvents.current?.cancel();
      if (!clientRequestId) throw e;
      throw new ConversationError({ source: "{error} Caller ID {clientRequestId} is saved. Use Inspect caller ID, never resubmit automatically.", values: { clientRequestId }, detail: textOf(e) });
    } finally { posting.current = false; setSubmittingGeneration(false); }
  };
  const send = () => run(async () => { await admitGeneration(type, ["normal", "quiet"].includes(type) ? draft : ""); });
  const clickQuickReply = async (index: number) => {
    if (!quickReplyButtons || quickReplyBusy) return;
    setQuickReplyBusy(true); setQuickReplyError("");
    try {
      const runtime = await api<Data>("/tavern-helper/runtime");
      if (runtime.mode !== "native" || !runtime.active || typeof runtime.executionId !== "string") throw new Error("Start the native Tavern Helper runtime before clicking QuickReply.");
      const receipt = await executeNativeQuickReply(api, { requestId: crypto.randomUUID(), expectedRevision: quickReplyButtons.revision, index, executionId: runtime.executionId });
      if (receipt.state !== "done") throw new Error(receipt.error?.message ?? "QuickReply execution failed or is uncertain. Inspect runtime state; do not retry automatically.");
      await loadQuickReplies();
    } catch (cause) { setQuickReplyError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setQuickReplyBusy(false); }
  };
  nativeSend.current = {
    check(generationType) {
      personaGenerationGuard();
      if (busy || edit || editorDirty || extensionDirty || !gen("durableAdmission") || !gen("discovery") || !gen(group ? "groupNormal" : generationType)) throw Error("The selected conversation is not ready for a script message.");
      if (sendButtons.current?.isDisabled()) throw new Error("An extension has disabled sending and reply alternatives.");
      if (watch || unresolved || pending.length) throw new Error("Resolve or inspect pending work before admitting another generation.");
    },
    admit(value, signal, assertActive, generationType) {
      const check = () => {
        if (signal.aborted) throw new Error("The script message owner was disconnected before admission.");
        assertActive(); nativeSend.current!.check(generationType);
      };
      // Consent is collected by the display controller for this exact literal draft.
      // Never interpret the selected manual generation type as script authority.
      return admitGeneration(generationType, value, check);
    },
  };
  const inspectPending = (item: PendingGeneration) => run(async () => {
    renderedEvents.current?.cancel();
    try { const next = await api<Data>(`/generations/by-client/${encode(item.clientRequestId)}`); setInspectedMissing(""); setRecord(next); setReviewed(""); forgetCompleted(next); if (!terminal(next.status) || next.drained === false) setWatch(next.requestId); await refreshOutcomes(); }
    catch (e) { if (e instanceof ApiError && e.status === 404) { setInspectedMissing(item.clientRequestId); throw new Error("No admission is visible yet. A delayed POST could still arrive. You may permanently abandon this caller key; do not resend it."); } throw e; }
  });
  const abandon = (item: PendingGeneration) => run(async () => { if (!window.confirm(t("Permanently abandon this caller key? Any delayed admission for it will be blocked. This does not replay the request."))) return; const next = await api<Data>(`/generations/by-client/${encode(item.clientRequestId)}/abandon`, { method: "POST", body: JSON.stringify({ characterId: item.characterId, chatId: item.chatId, targetKind: item.targetKind }) }); setRecord(next); forgetCompleted(next); await refreshOutcomes(); });
  const inspectRecord = (id: string) => run(async () => { renderedEvents.current?.cancel(); const next = await api<Data>(`/generations/${encode(id)}`); setRecord(next); setReviewed(""); forgetCompleted(next); if (!terminal(next.status) || next.drained === false) setWatch(id); });
  const acknowledge = () => run(async () => { if (!record || watch || reviewed !== `${record.requestId}:${record.seq}`) return; const next = await api<Data>(`/generations/${encode(record.requestId)}/acknowledge`, { method: "POST", body: JSON.stringify({ expectedSeq: record.seq }) }); setRecord(next); setReviewed(""); forgetCompleted(next); await refreshOutcomes(); });
  const lookupCaller = () => run(async () => {
    renderedEvents.current?.cancel();
    const next = await api<Data>(`/generations/by-client/${encode(lookupId.trim())}`);
    if (next.chatId !== chatId || next.targetKind !== target.kind || (!group && next.characterId !== target.id)) throw new ConversationError({ source: "This caller belongs to {targetKind} {characterId}, chat {chatId}. Open that target to recover it.", values: { targetKind: next.targetKind, characterId: next.characterId, chatId: next.chatId } });
    setRecord(next); setReviewed("");
    if (!terminal(next.status) || next.drained === false) setWatch(next.requestId);
    const legacyKey = `st-v1-pending:${next.clientRequestId}`;
    if (localStorage.getItem(legacyKey) !== null && window.confirm(t("This server confirms the caller identity and chat. Migrate this inspected legacy pending identity into the current server/account scope? No request will be replayed."))) {
      const item: PendingGeneration = { clientRequestId: next.clientRequestId, requestId: next.requestId, characterId: next.characterId, chatId: next.chatId, targetKind: next.targetKind };
      localStorage.setItem(pendingKey(base, handle, item), JSON.stringify(item)); localStorage.removeItem(legacyKey);
    }
    forgetCompleted(next); await refreshOutcomes();
  });

  const rawRow = async (index: number) => {
    const params = new URLSearchParams({ ...(group ? {} : { characterId: target.id }), after: String(index - 1), limit: "1" });
    const latest = await api<Page>(`${path}?${params}`); const row = latest.messages.find(item => item.index === index);
    if (!row) throw new Error("Message no longer exists. Reload the transcript."); return row;
  };
  const mutate = (action: "edit" | "delete" | "swipe", row: ChatMessage, text?: string, swipeId?: number) => run(async () => {
    if (personaBusy || personaUncertain || (personaContext?.needsApply === true && !personaApplied)) throw new Error("Persona context is not confirmed. Reload Persona context before changing messages.");
    const checkSwipe = () => {
      if (action !== "swipe") return;
      if (sendButtons.current?.isDisabled()) throw new Error("An extension has disabled sending and reply alternatives.");
      if (swipeControls.current?.buttons.isDisabled()) throw new Error("Reply alternatives are hidden.");
    };
    checkSwipe();
    if (action === "delete" && !window.confirm(t("Delete message at server index {index}?", { index: row.index }))) return;
    // Character mutations have no external expected-message field. Check the
    // displayed row before dispatch; group mutations also enforce it atomically.
    const current = await rawRow(row.index);
    if (current.mes !== row.mes || current.name !== row.name || current.swipe_id !== row.swipe_id || pretty(current.swipes) !== pretty(row.swipes)) throw new Error("Message changed. Reload before editing, deleting or selecting a swipe.");
    checkSwipe();
    if (group) await api(action === "swipe" ? `${path}/swipe` : `${path}/messages/${action}`, { method: "POST", body: JSON.stringify({ index: row.index, expectedMessage: row, ...(action === "edit" ? { text, nativeContext: nativeContext() } : {}), ...(action === "swipe" ? { swipeId } : {}) }) });
    else await api(`${path}/messages`, { method: "POST", body: JSON.stringify({ characterId: target.id, action, index: row.index, ...(action === "edit" ? { message: { mes: text }, nativeContext: nativeContext() } : {}), ...(action === "swipe" ? { swipeId } : {}) }) });
    setEdit(null); await loadPage();
  });
  const personaBlocked = personaBusy || personaUncertain || (Boolean(personaContext?.needsApply) && !personaApplied);
  const blocked = extensionSendingDisabled || busy || personaBlocked || Boolean(watch) || unresolved || pending.length > 0 || !gen("durableAdmission") || !gen("discovery");
  const generationModes = ["normal", "regenerate", "continue", ...(!group ? ["quiet"] : [])].filter(mode => gen(group ? `group${mode[0].toUpperCase()}${mode.slice(1)}` : mode));
  const transcriptBusy = busy || personaBlocked || Boolean(watch) || unresolved || pending.length > 0;
  const messageVariablesEnabled = cap(group ? "groupMessageVariables" : "messageVariables");
  const messageVariablesPath = messageVariablesIndex === null ? "" : resource(`messages/${messageVariablesIndex}/variables`);
  const chooseTab = (id: string) => {
    if (id === tab) return true;
    if ((editorDirty || extensionDirty) && !window.confirm(t("Discard the unsaved draft?"))) return false;
    setShowExtensions(false); setExtensionDirty(false); setEditorDirty(false); setTab(id);
    return true;
  };
  const chooseMessageVariables = (index: number) => {
    if (transcriptBusy || edit || (tab === "messageVariables" && index === messageVariablesIndex)) return;
    if (tab === "messageVariables") {
      if (editorDirty && !window.confirm(t("Discard the unsaved draft?"))) return;
      setEditorDirty(false);
    } else if (!chooseTab("messageVariables")) return;
    setMessageVariablesIndex(index);
  };
  const settingTabs = [{ id: "sampling", label: "Sampling", show: group ? cap("groupChatSampling") : cap("chatSampling"), keys: KEYS.sampling, name: "sampling" }, { id: "variables", label: "Local variables", show: !group && cap("macroManagement"), keys: KEYS.variables, name: "variables" }, { id: "world", label: "World book", show: !group && cap("worldInfoManagement"), keys: KEYS.world, name: "world-info" }];
  return <div className="settings-page conversation-page">{toolbarHidden && displayAvailable && displayState.status === "connected" && <button type="button" className="secondary-btn restore-toolbar" onClick={() => setToolbarHidden(false)}>{t("Show toolbar")}</button>}<div className="settings-heading"><div><div className="heading-kicker">{group ? t("GROUP · SUPPORTED SUBSET") : t("CONVERSATIONS")}</div><h1>{target.name}</h1><p>{chatId || t("Choose a chat or create one.")}</p></div><div className="resource-actions"><button className="secondary-btn" disabled={busy} onClick={() => void run(() => loadChats())}>{t("Refresh chats")}</button><button className="primary-btn" disabled={busy || !(group ? cap("groupChatCreate") : cap("chatCreate"))} onClick={() => void create()}>{t("New chat")}</button></div></div><Notice error={translate(error)} message={translate(message)}/><div className="conversation-workspace"><aside ref={chatPicker} aria-busy={busy} className="settings-card chat-picker">{chats.map(chat => <button key={chat.id} disabled={busy || chat.missing} className={`preset-item ${chatId === chat.id ? "selected" : ""}`} onClick={() => chooseChat(chat.id)}><span>{chat.id}</span>{chat.missing && <small>{t("Missing file")}</small>}</button>)}</aside><section className="settings-card chat-panel">{!chatId ? <p className="resource-help">{t("Select a conversation.")}</p> : <>
      {personaContextEnabled && <section className="persona-context-panel" aria-label={t("Persona context")}><div className="resource-actions"><div><h3>{t("Persona context")}</h3><p className="resource-help">{t("Resolution is read-only until you explicitly apply a Persona.")}</p></div><button className="secondary-btn" disabled={personaBusy} onClick={() => { if (personaSelection) void resolvePersonaContext(personaSelection); }}>{t("Reload Persona context")}</button></div>{personaError && <p role="alert" className="resource-warning">{t("Persona context is uncertain. Reload before continuing.")}</p>}{personaContext && <><p className="resource-help"><strong>{t("Current Persona")}</strong>: <code>{personaContext.selectedId || t("None")}</code> · <strong>{t("Proposed Persona")}</strong>: <code>{personaContext.proposedId || t("None")}</code></p><p className="resource-help"><strong>{t("Reason")}</strong>: {t(personaContextReasonLabels[personaContext.reason])} · <strong>{t("Locked Persona")}</strong>: <code>{personaContext.lockedId || t("None")}</code></p><p className="resource-help"><strong>{t("Source priority")}</strong>: {personaContextPriority.map(source => t(source)).join(" → ")}</p>{personaContext.choices.length > 0 && <label className="field">{t("Connected Persona")}<select aria-label={t("Connected Persona")} disabled={personaBusy || personaApplied} value={personaChoice} onChange={event => setPersonaChoice(event.target.value)}><option value="" disabled>{t("Choose connected Persona")}</option><option value="none">{t("Keep no connected Persona")}</option>{personaContext.choices.map(choice => <option key={choice.id} value={`persona:${choice.id}`}>{choice.name}</option>)}</select></label>}{personaContext.warnings.map((warning, index) => <p className="resource-warning" key={`${warning}-${index}`}>{warning}</p>)}{(personaContext.needsApply || personaContext.choices.length > 0) && <div className="resource-actions"><button className="primary-btn" disabled={personaBusy || personaUncertain || personaApplied || extensionDirty || (personaContext.reason === "choice" && !personaChoice)} onClick={() => void applyPersonaContext()}>{personaApplied ? t("Persona context applied") : t("Apply context Persona")}</button>{personaApplied && <span role="status" className="resource-help">{t("Applied for this conversation; reload explicitly to inspect again.")}</span>}</div>}</>}</section>}
      <div className="resource-actions"><button className="secondary-btn" disabled={busy} onClick={() => { if (discard()) { setEdit(null); void run(async () => { await Promise.all([loadPage(), refreshOutcomes()]); }); } }}>{t("Reload transcript & outcomes")}</button>{!group && cap("chatRename") && <button className="secondary-btn" disabled={transcriptBusy || Boolean(draft || edit) || editorDirty || extensionDirty} onClick={() => void rename()}>{t("Rename")}</button>}{(group ? cap("groupChatDelete") : cap("chatDelete")) && <button className="secondary-btn danger-button" disabled={transcriptBusy || Boolean(draft || edit) || editorDirty || extensionDirty} onClick={() => void deleteChat()}>{t("Delete chat")}</button>}</div>
      {cap("worldInfoManagement") && <ConversationWorldEditor key={chatId} ref={worldEditor} capabilities={capabilities} onDirtyChange={setWorldDirty}/>}
      <div className="resource-tabs">{[{ id: "messages", label: "Messages" }, { id: "outcomes", label: "Generation recovery" }, ...settingTabs.filter(item => item.show), ...(messageVariablesEnabled && messageVariablesIndex !== null ? [{ id: "messageVariables", label: "Message variables" }] : [])].map(item => <button key={item.id} className={tab === item.id ? "selected" : ""} disabled={busy} onClick={() => chooseTab(item.id)}>{t(item.label)}</button>)}</div>
      {tab === "messages" && <><div className="resource-actions"><button className="secondary-btn" disabled={busy || !page?.messages.length || page.messages[0].index === 0 || Boolean(edit)} onClick={() => setAnchor({ before: page!.messages[0].index })}>{t("Older")}</button><button className="secondary-btn" disabled={busy || !page?.messages.length || page.messages.at(-1)!.index >= page.total - 1 || Boolean(edit)} onClick={() => setAnchor({ after: page!.messages.at(-1)!.index })}>{t("Newer")}</button><button className="secondary-btn" disabled={busy || Boolean(edit)} onClick={() => setAnchor({ before: newest })}>{t("Latest")}</button><span className="resource-help">{page ? t("{first}–{last} / {total} stored rows", { first: page.messages[0]?.index ?? 0, last: page.messages.at(-1)?.index ?? 0, total: page.total }) : t("Loading…")}</span>{(group ? cap("groupChatRender") : cap("renderedTranscript")) && <label className="check-field"><input type="checkbox" checked={rendered} disabled={busy || Boolean(edit)} onChange={event => setRendered(event.target.checked)}/>{t("Display projection")}</label>}</div>
        {rendered && cap("tavernHelperDisplayTransport") && <div className="resource-actions"><button className="secondary-btn" disabled={!displayAvailable || displayState.status === "connecting"} onClick={() => { if (displayState.status === "connected") void displayController.current?.disconnect(); else void connectNativeDisplay(); }}>{t(displayState.status === "connected" ? "Disconnect native display" : displayState.status === "connecting" ? "Connecting native display…" : "Connect native display")}</button><span role="status" className="resource-help">{t(displayState.status === "connected" ? "Native display connected" : "Native display access is off")}</span><span className="resource-help">{t("Connected scripts can read and change displayed text and your composer draft, focus the composer, toggle the toolbar and displayed reasoning, refresh and focus the chat list, open or reload a World Info book without overwriting edits, refresh the prompt order and run a read-only prompt preview, write to the clipboard, and show dialogs and notifications. Clipboard reads require separate confirmation each time. Sending a script message requires confirmation for each message; draft writes alone never send or generate. Display output does not change saved messages.")}</span></div>}
        {displayState.error && <p role="alert" className="resource-warning">{t(displayState.error)}</p>}
        {displayAvailable && displayState.status === "connected" && promptSnapshot && <details open ref={promptPanel} className="preview-panel prompt-snapshot">
          <summary>{t("Prompt Manager")} · {t("Saved order")}</summary>
          {promptSnapshot.messages !== undefined && <p className="resource-help">{t("Preview: {count} messages · Draft excluded · Token counts unavailable", { count: promptSnapshot.messages })}</p>}
          <ol>{promptSnapshot.entries.map(entry => <li key={entry.identifier}>
            <details><summary>{entry.name || entry.identifier} · {t(entry.enabled ? "Enabled" : "Disabled")}</summary>
              <code>{entry.identifier}{entry.role && ` · ${entry.role}`}</code>
              {entry.content && <pre className="safe-pre">{entry.content}</pre>}
            </details>
          </li>)}</ol>
        </details>}
        {displayState.status === "connected" && extensionSelection && <details><summary>{t("QuickReply startup controls")}</summary><TavernHelperQuickReplyAutomation key={`${extensionSelection.kind}:${extensionSelection.id}:${extensionSelection.chatId}`} api={api} target={extensionSelection} disabled={!displayAvailable || busy}/></details>}
        {cap("extensions") && <div className="resource-actions"><button className="secondary-btn" aria-expanded={showExtensions} onClick={() => { if (showExtensions && extensionDirty && !window.confirm(t("Discard the unsaved extension settings draft?"))) return; setShowExtensions(!showExtensions); setExtensionDirty(false); }}>{t("Extensions")}</button></div>}
        {showExtensions && <ExtensionsPanel key={`${chatId}:${extensionEpoch}`} capabilities={capabilities} onDirtyChange={setExtensionDirty} onPrintMessages={printMessages} onReloadCurrentChat={printMessages} onSetSendButtonsEnabled={setSendButtonsEnabled} selection={extensionSelection} generationState={extensionGeneration} onRegisterPromptSource={cap("clientExtensionPrompts") ? registerPromptSource : undefined}/>}
        {extensionSendingDisabled && <p role="status" className="resource-help">{t("An extension has disabled sending and reply alternatives.")}</p>}
        {[...new Set(nativeControlStops.values())].map(requestId => <button key={requestId} className="secondary-btn danger-button" onClick={() => void run(async () => { await api(`/generations/${encode(requestId)}/cancel`, { method: "POST", body: "{}" }); setMessage("Cancellation requested; keep observing until the worker drains."); })}>{t("Stop generation")}</button>)}
        <div ref={rows} className="transcript-rows">{page?.messages.filter(row => typeof row.mes === "string").map(row => {
          const view = displayViews.get(row.index), display = rendered ? (group ? view?.display : row.native_display) ?? row.mes : row.mes;
          const html = rendered && page.formattingPolicy === "native-safe-showdown-v1" ? group ? view?.html : row.native_display_html : undefined;
          const reasoning = view?.displayReasoning ?? row.native_display_reasoning;
          const reasoningHtml = rendered && page.formattingPolicy === "native-safe-showdown-v1" ? group ? view?.reasoningHtml : row.native_display_reasoning_html : undefined;
          return <article className={`transcript-row ${row.is_user ? "user-message" : ""}`} key={row.index}><div className="resource-actions"><strong>{row.name || (row.is_user ? t("You") : target.name)}</strong><span className="resource-help">#{row.index}{row.is_system ? t(" · system") : ""}</span></div>{edit?.message.index === row.index ? <><label className="field">{t("Raw message text")}<textarea className="resource-text" value={edit.text} onChange={event => setEdit({ ...edit, text: event.target.value })}/></label><div className="resource-actions"><button className="secondary-btn" disabled={busy} onClick={() => setEdit(null)}>{t("Cancel edit")}</button><button className="primary-btn" disabled={transcriptBusy} onClick={() => void mutate("edit", edit.message, edit.text)}>{t("Save message")}</button></div></> : <MessageContent text={display ?? ""} html={html} index={row.index} publication={page}/>} {row.extra?.reasoning != null && <details><summary>{t("Stored reasoning")}</summary><pre className="safe-pre">{String(row.extra.reasoning)}</pre></details>}{rendered && reasoning && <details data-display-reasoning="" data-has-content={reasoning.trim() ? "true" : undefined} key={page.revision}><summary>{t("Display reasoning")}</summary><MessageContent text={reasoning} html={reasoningHtml} publication={page}/></details>}<div className="resource-actions">{messageVariablesEnabled && <button className="secondary-btn" disabled={transcriptBusy || Boolean(edit)} onClick={() => chooseMessageVariables(row.index)}>{t("Message variables")}</button>}{(group ? cap("groupChatMessageEdit") : cap("chatMutate")) && <button className="secondary-btn" disabled={transcriptBusy || Boolean(edit)} onClick={() => setEdit({ message: row, text: row.mes ?? "" })}>{t("Edit raw")}</button>}{(group ? cap("groupChatMessageDelete") : cap("chatMutate")) && <button className="secondary-btn" disabled={transcriptBusy || Boolean(edit)} onClick={() => void mutate("delete", row)}>{t("Delete")}</button>}{row.swipes && row.swipes.length > 1 && (group ? cap("groupChatSwipe") : capabilities.features?.swipes === true) && (
            swipesHidden ? !(countersHidden && row.index === page.total - 1) && <span className="resource-help" data-swipe-counter="">{t("Reply alternative")} {t("{current} / {total}", { current: (row.swipe_id ?? 0) + 1, total: row.swipes.length })}</span> :
            <label className="field">{t("Reply alternative")}<select disabled={extensionSendingDisabled || transcriptBusy || Boolean(edit)} value={row.swipe_id ?? 0} onChange={event => void mutate("swipe", row, undefined, Number(event.target.value))}>
              {row.swipes.map((_swipe, index) => <option key={index} value={index}>{t("{current} / {total}", { current: index + 1, total: row.swipes!.length })}</option>)}
            </select></label>
          )}</div>{row.native_regex_warnings != null && <pre className="resource-warning safe-pre">{pretty(row.native_regex_warnings)}</pre>}</article>;
        })}</div>{page?.warnings && <pre className="resource-warning safe-pre">{pretty(page.warnings)}</pre>}
      </>}
      {settingTabs.filter(item => item.show && item.id === tab).map(item => <DocumentEditor key={resource(item.name)} title={t(item.label)} path={resource(item.name)} keys={item.keys} limit={item.id === "variables" ? 8_388_608 : 1_048_576} onDirtyChange={setEditorDirty} readOnly={transcriptBusy} validateBeforeSave={item.id === "variables" ? (draft, signal) => validateTavernHelperVariables(api, "chat", draft.variables, group ? { groupId: target.id, chatId } : { characterId: target.id, chatId }, signal) : undefined} help={t(item.id === "sampling" ? "Only saved per-chat overrides: model, maxTokens, temperature, topP, frequencyPenalty, presencePenalty and stop. Empty overrides inherit server settings." : item.id === "world" ? "Set name to a native book name; empty string clears this chat binding." : "Chat-local variables only. Saving never executes macros.")}/>)}
      {tab === "messageVariables" && messageVariablesEnabled && messageVariablesIndex !== null && <DocumentEditor key={messageVariablesPath} title={t("Message variables")} path={messageVariablesPath} keys={KEYS.variables} limit={8_388_608} onDirtyChange={setEditorDirty} readOnly={transcriptBusy} validateBeforeSave={(draft, signal) => validateTavernHelperVariables(api, "message", draft.variables, group ? { groupId: target.id, chatId } : { characterId: target.id, chatId }, signal)} renderSnapshot={snapshot => <p className="resource-help">{t("Message server index {index} · selected swipeId {swipeId}", { index: snapshot.index, swipeId: snapshot.swipeId })}</p>} help={t("Variables for this message's selected reply only. Other replies and message text are unchanged. Saving validates the active native message schema; it never executes macros. Transcript changes require explicit reload.")}/>}
      {tab === "outcomes" && <section><h3>{t("Generation records")}</h3><div className="resource-actions"><label className="field">{t("Recover by caller ID")}<input value={lookupId} onChange={event => setLookupId(event.target.value)} placeholder="st-client-…"/></label><button className="secondary-btn" disabled={busy || Boolean(watch) || !lookupId.trim()} onClick={() => void lookupCaller()}>{t("Look up caller ID")}</button></div>{records.map(item => <div className="resource-actions outcome-row" key={item.requestId}><code>{item.clientRequestId || item.requestId}</code><span>{t(item.status)}{item.committed ? t(" · committed") : ""}</span><button className="secondary-btn" disabled={busy} onClick={() => void inspectRecord(item.requestId)}>{t("Inspect / observe")}</button></div>)}{nextRecord && <button className="secondary-btn" disabled={busy} onClick={() => void run(async () => { const params = new URLSearchParams({ characterId: target.id, chatId, targetKind: target.kind, limit: "20", before: nextRecord }); const next = await api<Data>(`/generations?${params}`); setRecords(previous => [...previous, ...next.generations]); setNextRecord(next.nextBefore); })}>{t("Older records")}</button>}</section>}
      {pending.length > 0 && <div className="resource-warning"><h3>{t("Saved caller IDs — no automatic replay")}</h3>{pending.map(item => <div className="outcome-row" key={item.clientRequestId}><code>{item.clientRequestId}</code><div className="resource-actions"><button className="secondary-btn" disabled={busy} onClick={() => void inspectPending(item)}>{t("Inspect caller ID")}</button>{inspectedMissing === item.clientRequestId && gen("durableAdmission") && <button className="secondary-btn" disabled={busy || Boolean(watch)} onClick={() => void abandon(item)}>{t("Permanently abandon key")}</button>}</div></div>)}</div>}
      {unresolved && <p className="resource-warning">{t("This chat has unresolved generation work. Inspect or observe it in Generation recovery before sending again.")}</p>}
      {record && <section className="generation-observation"><div className="resource-actions"><h3>{t(record.status)} · {record.committed ? t("committed") : t("not committed")}</h3><code>{t("seq {seq}", { seq: record.seq })}</code>{watch && gen("cancel") && <button className="secondary-btn danger-button" disabled={busy} onClick={() => void run(async () => { await api(`/generations/${encode(watch)}/cancel`, { method: "POST", body: "{}" }); setMessage("Cancellation requested; keep observing until the worker drains."); })}>{t("Request cancellation")}</button>}</div><p className="resource-help">{record.clientRequestId ?? record.requestId}</p><pre className="safe-pre">{record.text}</pre>{record.reasoning && <details><summary>{t("Generation reasoning")}</summary><pre className="safe-pre">{record.reasoning}</pre></details>}{record.error && <pre className="resource-warning safe-pre">{pretty(record.error)}</pre>}{record.usage && <details open><summary>{t("Backend-reported usage")}</summary><pre className="safe-pre">{pretty(record.usage)}</pre></details>}{record.toolCalls?.length > 0 && <details><summary>{t("Tool proposals (observation only)")}</summary><pre className="safe-pre">{pretty(record.toolCalls)}</pre></details>}{record.warnings && <pre className="resource-warning safe-pre">{pretty(record.warnings)}</pre>}{record.drained === true && terminal(record.status) && !record.acknowledged && gen("acknowledgeUnknown") && <><label className="check-field"><input type="checkbox" disabled={Boolean(watch) || busy} checked={reviewed === `${record.requestId}:${record.seq}`} onChange={event => setReviewed(event.target.checked ? `${record.requestId}:${record.seq}` : "")}/>{t("I reviewed this exact outcome. Local observation has stopped; acknowledge sequence {seq} without replay.", { seq: record.seq })}</label><button className="secondary-btn" disabled={busy || Boolean(watch) || reviewed !== `${record.requestId}:${record.seq}`} onClick={() => void acknowledge()}>{t("Acknowledge inspected outcome")}</button></>}</section>}
      {preview && <details open className="preview-panel"><summary>{t("Read-only prompt preview")}</summary><pre className="safe-pre">{pretty(preview)}</pre></details>}
      <GenerationCitations citations={record?.citations} label={t("Sources")} sourceLabel={t("Source")}/>
      {tab === "messages" && cap("tavernHelperRuntime") && extensionSelection && <TavernHelperComposerButtons key={`${target.kind}:${target.id}:${chatId}`} api={api} selection={extensionSelection} disabled={busy || personaBlocked || Boolean(edit) || editorDirty || extensionDirty} onRuntimeActiveChange={onRuntimeActiveChange}/>} 
      {tab === "messages" && quickReplyButtons && <section aria-label={t("QuickReply buttons")} aria-busy={quickReplyBusy} className="resource-actions">
        {quickReplyButtons.enabled && quickReplyButtons.buttons.map((button, index) => <button type="button" className="secondary-btn" key={`${button.scope}:${button.linkIndex}:${button.replyIndex}:${index}`} title={button.title || button.message} disabled={quickReplyBusy || busy || Boolean(edit) || editorDirty || extensionDirty} onClick={() => void clickQuickReply(index)}>{button.label || button.message.slice(0, 64)}</button>)}
        {!quickReplyButtons.enabled && <span className="resource-help">{t("QuickReply is disabled.")}</span>}
      </section>}
      {quickReplyError && <p role="alert" className="resource-warning">{quickReplyError}</p>}
      <div className="generation-composer"><label className="field">{type === "quiet" ? t("Quiet instruction (output is not committed)") : t("Message / draft")}<textarea ref={composerInput} className="resource-text" value={draft} disabled={busy || Boolean(watch)} onChange={event => { setDraft(event.target.value); setPreview(null); }}/></label><div className="resource-actions"><label className="field">{t("Generation type")}<select value={type} disabled={busy || Boolean(watch)} onChange={event => { setType(event.target.value); setPreview(null); }}>{generationModes.map(mode => <option key={mode} value={mode}>{t(mode)}</option>)}</select></label>{group && cap("groupChatPreview") && <label className="field">{t("Preview member")}<select disabled={busy} value={member} onChange={event => setMember(event.target.value)}>{target.members?.map(avatar => <option key={avatar} value={avatar.replace(/\.png$/, "")}>{avatar}</option>)}</select></label>}{(group ? cap("groupChatPreview") : gen(type === "normal" || type === "quiet" ? "preview" : `preview${type[0].toUpperCase()}${type.slice(1)}`)) && <button className="secondary-btn" disabled={busy || Boolean(edit) || editorDirty || extensionDirty || (group && !member)} onClick={() => void previewGeneration()}>{t("Preview")}</button>}<button className="primary-btn" disabled={blocked || Boolean(edit) || editorDirty || extensionDirty || !generationModes.includes(type) || (type === "normal" && !draft.trim())} onClick={() => void send()}>{watch ? t("Observing…") : t("Generate")}</button></div></div>
    </>}</section></div></div>;
}
