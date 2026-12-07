import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { synthesizeEnvironmentSpeech } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { m } from "~/i18n/messages";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";

export type TtsPlaybackStatus = "idle" | "loading" | "playing";

interface TtsSnapshot {
  readonly messageId: string | null;
  readonly status: TtsPlaybackStatus;
}

let snapshot: TtsSnapshot = { messageId: null, status: "idle" };
let activeAudio: HTMLAudioElement | null = null;
let activeObjectUrl: string | null = null;
let activeAbort: AbortController | null = null;
let requestSeq = 0;

const listeners = new Set<() => void>();

function emit(next: TtsSnapshot) {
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

function getSnapshot(): TtsSnapshot {
  return snapshot;
}

function cleanupMedia() {
  if (activeAudio) {
    activeAudio.onended = null;
    activeAudio.onerror = null;
    try {
      activeAudio.pause();
    } catch {}
    activeAudio = null;
  }
  if (activeObjectUrl) {
    URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = null;
  }
}

export function stopTtsPlayback() {
  requestSeq += 1;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  cleanupMedia();
  if (snapshot.status !== "idle" || snapshot.messageId !== null) {
    emit({ messageId: null, status: "idle" });
  }
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function toggleNarrateMessage(input: {
  readonly messageId: string;
  readonly prepared: PreparedConnection;
  readonly text: string;
  readonly voice?: string;
  readonly onError?: (message: string) => void;
}) {
  if (snapshot.messageId === input.messageId && snapshot.status !== "idle") {
    stopTtsPlayback();
    return;
  }

  stopTtsPlayback();
  const seq = ++requestSeq;
  const abort = new AbortController();
  activeAbort = abort;
  const audio = new Audio();
  activeAudio = audio;
  emit({ messageId: input.messageId, status: "loading" });

  try {
    const result = await runEnvironmentSpeech(
      synthesizeEnvironmentSpeech(input.prepared, {
        text: input.text,
        ...(input.voice ? { voice: input.voice } : {}),
      }),
      { signal: abort.signal },
    );

    if (seq !== requestSeq || abort.signal.aborted) {
      cleanupMedia();
      return;
    }

    const bytes = decodeBase64ToBytes(result.audioBase64);
    const blob = new Blob([bytes], { type: result.mimeType || "audio/mpeg" });
    const url = URL.createObjectURL(blob);
    activeObjectUrl = url;
    audio.src = url;

    audio.onended = () => {
      if (seq === requestSeq) {
        cleanupMedia();
        emit({ messageId: null, status: "idle" });
      }
    };
    audio.onerror = () => {
      if (seq === requestSeq) {
        cleanupMedia();
        emit({ messageId: null, status: "idle" });
        input.onError?.(m(msg("Audio playback failed.")));
      }
    };

    await audio.play();
    if (seq !== requestSeq) {
      cleanupMedia();
      return;
    }
    emit({ messageId: input.messageId, status: "playing" });
  } catch (error) {
    if (seq !== requestSeq || abort.signal.aborted) return;
    cleanupMedia();
    emit({ messageId: null, status: "idle" });
    input.onError?.(errorDisplayMessage(error, m) ?? m(msg("Could not narrate this message.")));
  } finally {
    if (activeAbort === abort) {
      activeAbort = null;
    }
  }
}

export function useTtsPlaybackState(messageId: string): TtsPlaybackStatus {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return current.messageId === messageId ? current.status : "idle";
}
