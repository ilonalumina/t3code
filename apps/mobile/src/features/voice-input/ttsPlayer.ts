import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { synthesizeEnvironmentSpeech } from "@t3tools/client-runtime/voice-input";
import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { m } from "../../i18n/messages";
import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";
import { runSpeech } from "./voiceDestination";

export type MobileTtsStatus = "idle" | "loading" | "playing";

interface MobileTtsSnapshot {
  readonly messageId: string | null;
  readonly status: MobileTtsStatus;
}

let snapshot: MobileTtsSnapshot = { messageId: null, status: "idle" };
let activePlayer: AudioPlayer | null = null;
let activeSession: ReturnType<typeof createAudioPlaybackSession> | null = null;
let activeSub: { remove(): void } | null = null;
let activeFile: File | null = null;
let activeAbort: AbortController | null = null;
let requestSeq = 0;

const listeners = new Set<() => void>();

function emit(next: MobileTtsSnapshot) {
  snapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): MobileTtsSnapshot {
  return snapshot;
}

function cleanupPlayer() {
  if (activeSub) {
    try {
      activeSub.remove();
    } catch {}
    activeSub = null;
  }
  if (activeSession) {
    activeSession.pause();
    activeSession = null;
  }
  if (activePlayer) {
    disposeAudioPlayer(activePlayer);
    activePlayer = null;
  }
  if (activeFile) {
    try {
      if (activeFile.exists) activeFile.delete();
    } catch {}
    activeFile = null;
  }
}

export function stopMobileTtsPlayback() {
  requestSeq += 1;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  cleanupPlayer();
  if (snapshot.status !== "idle" || snapshot.messageId !== null) {
    emit({ messageId: null, status: "idle" });
  }
}

export async function toggleMobileNarrateMessage(input: {
  readonly messageId: string;
  readonly prepared: PreparedConnection;
  readonly text: string;
  readonly voice?: string;
  readonly onError?: (message: string) => void;
}) {
  if (snapshot.messageId === input.messageId && snapshot.status !== "idle") {
    stopMobileTtsPlayback();
    return;
  }

  stopMobileTtsPlayback();
  const seq = ++requestSeq;
  const abort = new AbortController();
  activeAbort = abort;
  emit({ messageId: input.messageId, status: "loading" });

  try {
    const result = await runSpeech(
      synthesizeEnvironmentSpeech(input.prepared, {
        text: input.text,
        ...(input.voice ? { voice: input.voice } : {}),
      }),
      abort.signal,
    );

    if (seq !== requestSeq || abort.signal.aborted) return;

    const file = new File(Paths.cache, `t3-tts-${seq}.mp3`);
    file.write(result.audioBase64, { encoding: "base64" });
    activeFile = file;

    if (seq !== requestSeq || abort.signal.aborted) {
      cleanupPlayer();
      return;
    }

    const player = createAudioPlayer(file.uri, { updateInterval: 250 });
    const session = createAudioPlaybackSession(player);
    activePlayer = player;
    activeSession = session;

    activeSub = player.addListener("playbackStatusUpdate", (status) => {
      if (seq !== requestSeq) return;
      if (status.didJustFinish || status.error) {
        const failed = Boolean(status.error);
        cleanupPlayer();
        emit({ messageId: null, status: "idle" });
        if (failed) {
          input.onError?.(m(msg("Audio playback failed.")));
        }
      }
    });

    await session.play();
    if (seq !== requestSeq) {
      cleanupPlayer();
      return;
    }
    emit({ messageId: input.messageId, status: "playing" });
  } catch (error) {
    if (seq !== requestSeq || abort.signal.aborted) return;
    cleanupPlayer();
    emit({ messageId: null, status: "idle" });
    input.onError?.(errorDisplayMessage(error, m) ?? m(msg("Could not narrate this message.")));
  } finally {
    if (activeAbort === abort) {
      activeAbort = null;
    }
  }
}

export function useMobileTtsPlaybackState(messageId: string): MobileTtsStatus {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return current.messageId === messageId ? current.status : "idle";
}
