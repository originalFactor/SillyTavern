"use client";

import { useEffect, useRef, useState } from "react";
import { activeConnectionBase } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { createTavernHelperAudioController, type AudioApiClient, type AudioPlayerState, type AudioSelection, type TavernHelperAudioController } from "@/lib/tavern-helper-audio";
type Props = { api: AudioApiClient; selection: AudioSelection | undefined; enabled: boolean };
type Attempt = { api: AudioApiClient; selection: AudioSelection; baseUrl: string; replaceDisconnected: boolean; id: number };

export function TavernHelperAudioPlayer({ api, selection, enabled }: Props) {
  const { t } = useI18n();
  const characterId = selection?.characterId;
  const groupId = selection?.groupId;
  const chatId = selection?.chatId;
  const completeSelection = !!selection && !!chatId && (!!characterId !== !!groupId);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [replaceDisconnected, setReplaceDisconnected] = useState(false);
  const [state, setState] = useState<AudioPlayerState>({ status: "disconnected", error: "" });
  const music = useRef<HTMLAudioElement>(null);
  const ambient = useRef<HTMLAudioElement>(null);
  const messageSound = useRef<HTMLAudioElement>(null);
  const controller = useRef<TavernHelperAudioController | null>(null);
  const attemptNumber = useRef(0);
  const admittedAttempt = useRef<Attempt | null>(null);
  const matches = !!attempt && enabled && attempt.api === api && attempt.selection.characterId === characterId && attempt.selection.groupId === groupId && attempt.selection.chatId === chatId;

  useEffect(() => {
    if (!attempt) return;
    if (!enabled || attempt.api !== api || attempt.selection.characterId !== characterId || attempt.selection.groupId !== groupId || attempt.selection.chatId !== chatId || !music.current || !ambient.current || !messageSound.current) {
      setAttempt(null);
      setState({ status: "disconnected", error: "" });
      return;
    }
    if (admittedAttempt.current === attempt) {
      setAttempt(null);
      setState({ status: "disconnected", error: "Audio connection was interrupted. Explicitly reconnect." });
      return;
    }
    admittedAttempt.current = attempt;
    let active = true;
    let player: TavernHelperAudioController;
    try {
      player = createTavernHelperAudioController({
        api: attempt.api,
        selection: attempt.selection,
        baseUrl: attempt.baseUrl,
        media: { bgm: music.current, ambient: ambient.current },
        messageSound: messageSound.current,
        onState: next => { if (active) setState(next); },
      });
    } catch {
      setAttempt(null);
      setState({ status: "disconnected", error: "Audio connection is invalid. Check the selected conversation and server before reconnecting." });
      return;
    }
    controller.current = player;
    const pagehide = () => { player.dispose(); setAttempt(null); };
    window.addEventListener("pagehide", pagehide);
    void player.connect({ replaceDisconnected: attempt.replaceDisconnected });
    return () => {
      active = false;
      window.removeEventListener("pagehide", pagehide);
      player.dispose();
      if (controller.current === player) controller.current = null;
    };
  }, [attempt, api, characterId, groupId, chatId, enabled]);

  const connect = () => {
    if (!enabled || !completeSelection || !selection) return;
    controller.current?.dispose();
    setState({ status: "connecting", error: "" });
    // This handler is the only admission path. No media or network exists before it.
    setAttempt({ api, selection, baseUrl: activeConnectionBase() || window.location.origin, replaceDisconnected, id: ++attemptNumber.current });
  };
  const disconnect = () => {
    void controller.current?.disconnect();
    if (!controller.current) setAttempt(null);
    setState({ status: "disconnected", error: "" });
  };
  const connected = matches && state.status === "connected";
  const connecting = matches && state.status === "connecting";

  return <details className="settings-card" aria-label={t("Script audio")} aria-busy={connecting}>
    <summary>{t("Script audio")}{connected ? ` · ${t("Connected")}` : ""}{state.error && <span className="resource-warning" role="alert">{` · ${t(state.error)}`}</span>}</summary>
    <div className="resource-actions">
      <div>
        <h2>{t("Script audio")}</h2>
        <p className="resource-help">{t("Connect explicitly to allow script music, ambient audio and message sounds on this device. Disconnecting stops all audio.")}</p>
      </div>
      {connected || connecting ? <button type="button" className="secondary-btn" onClick={disconnect}>{t("Disconnect audio")}</button> :
        <button type="button" className="secondary-btn" disabled={!enabled || !completeSelection} onClick={connect}>{t("Enable audio on this device")}</button>}
    </div>
    {!connected && !connecting && <label className="field">
      <span><input type="checkbox" checked={replaceDisconnected} onChange={event => setReplaceDisconnected(event.target.checked)}/>{" "}{t("Replace an expired or disconnected audio player")}</span>
    </label>}
    {!enabled && <p className="resource-help">{t("Native or browser mode is required for script audio.")}</p>}
    {enabled && !completeSelection && <p className="resource-help">{t("Choose a character or group and conversation before enabling audio.")}</p>}
    {matches && <div className="resource-actions" key={attempt.id}>
      <label className="field">{t("Music")}<audio ref={music} controls preload="none" aria-label={t("Music")}/></label>
      <label className="field">{t("Ambient")}<audio ref={ambient} controls preload="none" aria-label={t("Ambient")}/></label>
      <audio ref={messageSound} preload="none" aria-label={t("Message sound")}/>
    </div>}
    <p className="resource-help" role="status">{t(connected ? "Audio connected on this device." : connecting ? "Connecting audio…" : "Audio disconnected.")}</p>
  </details>;
}
