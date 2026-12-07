import { it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, SecretProviderId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

it.effect.each(["openai", "xai"] as const)("sends only to %s using its own saved key", (provider) =>
  Effect.gen(function* () {
    const reference = {
      provider: SecretProviderId.make("work"),
      reference: "op://Work/Voice/key",
    };
    let resolved: string | undefined;
    let cached: string | undefined;
    const read = vi.fn(() => Effect.sync(() => [(cached ??= resolved)]));
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: "hello" }));
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(
            Layer.mock(SecretResolver.SecretResolver)({
              read,
              label: () => Effect.succeed("Work"),
              invalidate: () =>
                Effect.sync(() => {
                  cached = undefined;
                }),
            }),
          ),
        ),
      ),
    );
    // A full dictionary plus a hint still stays within xAI's 100-term limit.
    const words = Array.from({ length: 99 }, (_, index) => `word${index}`);
    const transcribe = (pcm = new Uint8Array(new Float32Array([0, 0.5]).buffer)) =>
      service
        .transcribe(provider, pcm, {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "en",
          speechCustomWords: ["T3 Code", ...words].map((term) => ({ term, aliases: [] })),
          speechHints: ["Server"],
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey(provider === "openai" ? "xai" : "openai", Redacted.make("other"));
    expect((yield* Effect.flip(transcribe()))._tag).toBe("CloudSpeechError");
    yield* service.setKey(provider, Redacted.make("chosen"));
    expect(yield* service.configured).toEqual({ openai: true, xai: true, openrouter: false });
    yield* Effect.flip(transcribe(new Uint8Array(3)));
    expect(upstream).not.toHaveBeenCalled();
    expect(yield* transcribe()).toBe("hello");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe(
      {
        openai: "https://api.openai.com/v1/audio/transcriptions",
        xai: "https://api.x.ai/v1/stt",
      }[provider],
    );
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer chosen");
    const form = init?.body as FormData;
    expect(form.get("model")).toBe(
      provider === "openai" ? "gpt-transcribe" : "grok-voice-transcribe-2.0",
    );
    expect(form.getAll(provider === "openai" ? "keywords[]" : "keyterm")).toEqual([
      "Server",
      "T3 Code",
      ...words.slice(0, 98),
    ]);
    expect(form.get(provider === "openai" ? "languages[]" : "language")).toBe("en");
    expect([...form.keys()].at(-1)).toBe("file");
    const wav = new DataView(yield* Effect.promise(() => (form.get("file") as Blob).arrayBuffer()));
    expect(wav.getUint32(24, true)).toBe(16_000);
    expect(wav.getInt16(46, true)).toBe(16384);
    upstream.mockResolvedValueOnce(new Response("sensitive upstream diagnostic", { status: 401 }));
    expect(yield* Effect.flip(transcribe())).toMatchObject({ provider, reason: "rejected-key" });
    yield* service.setKey(provider, null);
    expect((yield* service.configured)[provider]).toBe(false);
    yield* Effect.flip(transcribe());
    expect(upstream).toHaveBeenCalledTimes(2);
    yield* service.setKey(provider, reference);
    expect((yield* service.configured)[provider]).toBe(true);
    expect(read).not.toHaveBeenCalled();
    resolved = "resolved-fixture";
    expect(yield* transcribe()).toBe("hello");
    expect(read).toHaveBeenCalledWith([reference]);
    expect(new Headers(upstream.mock.calls[2]?.[1]?.headers).get("authorization")).toBe(
      "Bearer resolved-fixture",
    );
    resolved = undefined;
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      provider,
      reason: "unreadable-key",
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  }),
);

it.effect("uploads to OpenRouter only for a listed exact model, as zero-retention JSON WAV", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname.endsWith("/models")
        ? Response.json({ data: [{ id: "acme/transcribe-1" }, { id: "acme/transcribe-2" }] })
        : Response.json({ text: "hello" }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    const uploads = () =>
      upstream.mock.calls.filter(([url]) => String(url).endsWith("/audio/transcriptions"));
    const transcribe = (model: string | undefined) =>
      service
        .transcribe(
          "openrouter",
          new Uint8Array(new Float32Array([0, 0.5]).buffer),
          { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "en" },
          model,
        )
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    yield* service.setKey("openrouter", Redacted.make("router-key"));
    expect(yield* Effect.flip(transcribe(undefined))).toMatchObject({ provider: "openrouter" });
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(yield* Effect.flip(transcribe("acme/transcribe-2"))).toMatchObject({
      reason: "unavailable",
    });
    expect(yield* Effect.flip(transcribe("acme/delisted"))).toMatchObject({
      provider: "openrouter",
    });
    expect(uploads()).toEqual([]);
    expect(yield* transcribe("acme/transcribe-2")).toBe("hello");
    const [[url, init]] = uploads() as [[URL, RequestInit]];
    expect(new URL(String(upstream.mock.calls[0]![0])).searchParams.get("zdr")).toBe("true");
    expect(String(url)).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer router-key");
    expect(headers.get("content-type")).toContain("application/json");
    const body = JSON.parse(yield* Effect.promise(() => new Response(init.body).text())) as {
      model: string;
      models?: unknown;
      provider: { zdr: boolean };
      input_audio: { format: string; data: string };
    };
    expect(body).toMatchObject({
      model: "acme/transcribe-2",
      provider: { zdr: true },
      input_audio: { format: "wav" },
    });
    expect(body.models).toBeUndefined();
    const wav = Buffer.from(body.input_audio.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readInt16LE(46)).toBe(16384);
  }),
);

it.effect("synthesizes speech via xAI or local endpoint without leaking T3_TTS_API_KEY to xAI", () =>
  Effect.gen(function* () {
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]);
    const upstream = vi.fn<typeof fetch>(
      async () => new Response(mp3Bytes, { status: 200, headers: { "content-type": "audio/mpeg" } }),
    );
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        ),
      ),
    );
    const synthesize = (
      text: string,
      env: Readonly<Record<string, string>> = {},
      voice?: string,
    ) =>
      service
        .synthesize({ text, ...(voice ? { voice } : {}) })
        .pipe(
          Effect.provideService(FetchHttpClient.Fetch, upstream),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );

    expect(yield* Effect.flip(synthesize("```ts\nconst n = 1;\n```"))).toMatchObject({
      _tag: "SpeechSynthesizeError",
      reason: "empty-text",
    });
    expect(yield* Effect.flip(synthesize("Hello world"))).toMatchObject({
      _tag: "SpeechSynthesizeError",
      reason: "unconfigured",
    });
    expect(upstream).not.toHaveBeenCalled();

    // Auto mode with T3_TTS_BASE_URL + T3_TTS_API_KEY routes strictly to local, never api.x.ai.
    const localResult = yield* synthesize("Hello **world**", {
      T3_TTS_BASE_URL: "http://127.0.0.1:8000/",
      T3_TTS_API_KEY: "sk-local-only",
      T3_TTS_MODEL: "custom-tts",
      T3_TTS_VOICE: "nova",
    });
    expect(localResult).toEqual({
      audioBase64: Buffer.from(mp3Bytes).toString("base64"),
      mimeType: "audio/mpeg",
      provider: "local",
      voice: "nova",
    });
    const [localUrl, localInit] = upstream.mock.calls[0]!;
    expect(String(localUrl)).toBe("http://127.0.0.1:8000/v1/audio/speech");
    expect(new Headers(localInit?.headers).get("authorization")).toBe("Bearer sk-local-only");
    expect(JSON.parse(yield* Effect.promise(() => new Response(localInit?.body).text()))).toEqual({
      model: "custom-tts",
      voice: "nova",
      input: "Hello world",
      response_format: "mp3",
    });

    // Auto mode with XAI_API_KEY env fallback (no saved key) routes to xAI.
    const xaiEnvResult = yield* synthesize("Hello env xAI", { XAI_API_KEY: "xai-env-key" });
    expect(xaiEnvResult.provider).toBe("xai");
    expect(String(upstream.mock.calls[1]![0])).toBe("https://api.x.ai/v1/tts");
    expect(new Headers(upstream.mock.calls[1]![1]?.headers).get("authorization")).toBe(
      "Bearer xai-env-key",
    );

    // Explicit xAI mode without an xAI key fails unconfigured even if local TTS is set.
    expect(
      yield* Effect.flip(
        synthesize("Need xAI", {
          T3_TTS_PROVIDER: "xai",
          T3_TTS_BASE_URL: "http://127.0.0.1:8000",
          T3_TTS_API_KEY: "sk-local-only",
        }),
      ),
    ).toMatchObject({ _tag: "SpeechSynthesizeError", reason: "unconfigured" });

    // Invalid T3_TTS_PROVIDER fails explicitly rather than silently falling back to auto.
    expect(
      yield* Effect.flip(
        synthesize("Bad provider", {
          T3_TTS_PROVIDER: "xaai",
          T3_TTS_BASE_URL: "http://127.0.0.1:8000",
        }),
      ),
    ).toMatchObject({ _tag: "SpeechSynthesizeError", reason: "unconfigured" });

    // Saved xAI key routes to xAI in auto mode, and T3_TTS_PROVIDER=local still overrides it.
    yield* service.setKey("xai", Redacted.make("xai-saved-key"));
    const xaiResult = yield* synthesize("Hi from xAI", {}, "rex");
    expect(xaiResult).toEqual({
      audioBase64: Buffer.from(mp3Bytes).toString("base64"),
      mimeType: "audio/mpeg",
      provider: "xai",
      voice: "rex",
    });
    const [xaiUrl, xaiInit] = upstream.mock.calls[2]!;
    expect(String(xaiUrl)).toBe("https://api.x.ai/v1/tts");
    expect(new Headers(xaiInit?.headers).get("authorization")).toBe("Bearer xai-saved-key");
    expect(JSON.parse(yield* Effect.promise(() => new Response(xaiInit?.body).text()))).toEqual({
      text: "Hi from xAI",
      voice_id: "rex",
      language: "auto",
      output_format: {
        codec: "mp3",
        sample_rate: 24000,
        bit_rate: 128000,
      },
    });

    const forcedLocal = yield* synthesize("Stay local", {
      T3_TTS_PROVIDER: "local",
      T3_TTS_BASE_URL: "http://127.0.0.1:8000",
    });
    expect(forcedLocal.provider).toBe("local");
    expect(String(upstream.mock.calls[3]![0])).toBe("http://127.0.0.1:8000/v1/audio/speech");

    upstream.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    expect(yield* Effect.flip(synthesize("Fail auth"))).toMatchObject({
      _tag: "SpeechSynthesizeError",
      reason: "rejected-key",
    });

    upstream.mockResolvedValueOnce(new Response("slow down", { status: 429 }));
    expect(yield* Effect.flip(synthesize("Fail quota"))).toMatchObject({
      _tag: "SpeechSynthesizeError",
      reason: "rate-limit",
    });

    upstream.mockResolvedValueOnce(new Response("boom", { status: 500 }));
    expect(yield* Effect.flip(synthesize("Fail server"))).toMatchObject({
      _tag: "SpeechSynthesizeError",
      reason: "unavailable",
    });
  }),
);
