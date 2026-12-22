"use client";

import { useEffect, useState } from "react";
import { createApiClient } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { assertTavernHelperRuntimeStatus, type TavernHelperRuntimeMode } from "@/lib/tavern-helper";
import { TavernHelperAudioPlayer } from "@/components/tavern-helper-audio-player";
import type { AudioSelection } from "@/lib/tavern-helper-audio";

type AudioContext = { available: boolean; mode: TavernHelperRuntimeMode; selection: AudioSelection | undefined };

export function TavernHelperAudioHost() {
  const { t } = useI18n();
  const [api] = useState(createApiClient);
  const [context, setContext] = useState<AudioContext | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const next = assertTavernHelperRuntimeStatus(await api("/tavern-helper/runtime", { signal: controller.signal, timeoutMs: 5000 }));
        if (controller.signal.aborted) return;
        const { characterId, groupId, chatId } = next.selection;
        const selection: AudioSelection | undefined = groupId && chatId && !characterId ? { groupId, chatId }
          : characterId && chatId && !groupId ? { characterId, chatId } : undefined;
        setContext(previous => previous?.available === next.available && previous.mode === next.mode
          && previous.selection?.characterId === selection?.characterId && previous.selection?.groupId === selection?.groupId && previous.selection?.chatId === selection?.chatId
          ? previous : { available: next.available, mode: next.mode, selection });
        setError("");
      } catch {
        if (!controller.signal.aborted) {
          setContext(null);
          setError("Audio is disconnected while runtime status is unavailable. Refresh the connection before enabling playback again.");
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api]);

  return <div className="helper-audio-host">
    {error && <p className="resource-warning" role="alert">{t(error)}</p>}
    <TavernHelperAudioPlayer api={api} selection={context?.selection} enabled={context?.available === true && (context.mode === "native" || context.mode === "browser")}/>
  </div>;
}
