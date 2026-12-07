import {
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  SettingsSecretValue,
  SpeechSynthesizeError,
  isSecretReference,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  type EnvironmentSpeechSynthesizeRequest,
  type EnvironmentSpeechSynthesizeResult,
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";
import { prepareTextForSpeech } from "./ttsText.ts";

const XAI_TTS_URL = "https://api.x.ai/v1/tts";
const DEFAULT_XAI_TTS_VOICE = "ara";
const DEFAULT_LOCAL_TTS_MODEL = "tts-1";
const DEFAULT_LOCAL_TTS_VOICE = "alloy";

const ttsEnvConfig = Config.all({
  provider: Config.String("T3_TTS_PROVIDER").pipe(Config.withDefault("auto")),
  baseUrl: Config.String("T3_TTS_BASE_URL").pipe(Config.withDefault("")),
  voice: Config.String("T3_TTS_VOICE").pipe(Config.withDefault("")),
  model: Config.String("T3_TTS_MODEL").pipe(Config.withDefault(DEFAULT_LOCAL_TTS_MODEL)),
  localApiKey: Config.String("T3_TTS_API_KEY").pipe(Config.withDefault("")),
  xaiApiKey: Config.String("XAI_API_KEY").pipe(Config.withDefault("")),
});

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
};
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

function wave(samples: Float32Array) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]!;
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
    readonly synthesize: (
      input: EnvironmentSpeechSynthesizeRequest,
    ) => Effect.Effect<
      EnvironmentSpeechSynthesizeResult,
      SpeechSynthesizeError | ServerSettingsError
    >;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const credentials = settings.getSettings.pipe(
      Effect.map((value) => value.cloudSpeechCredentials),
    );
    const configured = credentials.pipe(
      Effect.map(({ openai, xai, openrouter }) => ({
        openai: Boolean(openai),
        xai: Boolean(xai),
        openrouter: Boolean(openrouter),
      })),
    );
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(HttpClientRequest.get(OPENROUTER_CATALOG_URL)).pipe(
        Effect.mapError(unavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      yield* settings.updateSettings({
        cloudSpeechCredentials: {
          [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        },
      });
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
      ) {
        const source = (yield* credentials)[provider];
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const samples = yield* Effect.try({
          try: () => decodeSpeechPcm(pcm),
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // A vault that locked since the last recording must not authorize a new upload.
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const unreadable = () => new CloudSpeechError({ provider, reason: "unreadable-key" });
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(unreadable),
        );
        if (!isApiKey(key)) return yield* unreadable();
        const audio = wave(samples);
        const request = HttpClientRequest.post(endpoints[provider].url).pipe(
          HttpClientRequest.bearerToken(Redacted.make(key)),
          provider === "openrouter"
            ? openRouterBody(model!, audio, language)
            : audioBody(provider, audio, language, options),
        );
        const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
        // A catalog fetch or vault lookup may have outlived the credential it started with.
        const current = (yield* credentials)[provider];
        if (!current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        const response = yield* execute(request).pipe(Effect.mapError(unavailable));
        if (response.status < 200 || response.status >= 300)
          return yield* new CloudSpeechError({
            provider,
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : response.status === 404 && provider === "openrouter"
                    ? "model-unavailable"
                    : "unavailable",
          });
        const { text } = yield* HttpClientResponse.schemaBodyJson(
          EnvironmentSpeechTranscriptionResult,
        )(response).pipe(Effect.mapError(unavailable));
        const corrected = applySpeechAliases(text, options.speechCustomWords);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    const resolveXaiTtsKey = Effect.fn("CloudSpeech.resolveXaiTtsKey")(function* (
      envXaiApiKey: string,
    ) {
      const source = (yield* credentials).xai;
      if (source) {
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const resolved = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.orElseSucceed(() => ""),
        );
        if (resolved && isApiKey(resolved)) return resolved;
      }
      const trimmed = envXaiApiKey.trim();
      if (trimmed && isApiKey(trimmed)) return trimmed;
      return null;
    });

    const synthesize = Effect.fn("CloudSpeech.synthesize")(
      function* (input: EnvironmentSpeechSynthesizeRequest) {
        const spoken = prepareTextForSpeech(input.text);
        if (!spoken) {
          return yield* new SpeechSynthesizeError({ reason: "empty-text" });
        }

        const env = yield* ttsEnvConfig.pipe(
          Effect.orElseSucceed(() => ({
            provider: "auto",
            baseUrl: "",
            voice: "",
            model: DEFAULT_LOCAL_TTS_MODEL,
            localApiKey: "",
            xaiApiKey: "",
          })),
        );
        const providerMode = env.provider.trim().toLowerCase() || "auto";
        if (providerMode !== "auto" && providerMode !== "xai" && providerMode !== "local") {
          return yield* new SpeechSynthesizeError({
            reason: "unconfigured",
            detail: "Invalid T3_TTS_PROVIDER value. Use auto, xai, or local.",
          });
        }
        const localBaseUrl = env.baseUrl.trim().replace(/\/+$/, "");
        const envVoice = env.voice.trim();
        const xaiKey = providerMode === "local" ? null : yield* resolveXaiTtsKey(env.xaiApiKey);

        const useXai =
          providerMode === "xai" || (providerMode !== "local" && Boolean(xaiKey));

        if (useXai) {
          if (!xaiKey) {
            return yield* new SpeechSynthesizeError({ reason: "unconfigured" });
          }
          const voice = (input.voice || envVoice || DEFAULT_XAI_TTS_VOICE).trim();
          const req = HttpClientRequest.post(XAI_TTS_URL).pipe(
            HttpClientRequest.bearerToken(Redacted.make(xaiKey)),
            HttpClientRequest.bodyJsonUnsafe({
              text: spoken,
              voice_id: voice,
              language: "auto",
              output_format: {
                codec: "mp3",
                sample_rate: 24000,
                bit_rate: 128000,
              },
            }),
          );
          const response = yield* execute(req).pipe(
            Effect.mapError(
              () =>
                new SpeechSynthesizeError({
                  reason: "unavailable",
                  detail: "xAI TTS request failed",
                }),
            ),
          );
          if (response.status < 200 || response.status >= 300) {
            return yield* new SpeechSynthesizeError({
              reason:
                response.status === 429
                  ? "rate-limit"
                  : [401, 402, 403].includes(response.status)
                    ? "rejected-key"
                    : "unavailable",
              detail: `xAI TTS HTTP ${response.status}`,
            });
          }
          const buf = yield* response.arrayBuffer.pipe(
            Effect.mapError(
              () =>
                new SpeechSynthesizeError({
                  reason: "unavailable",
                  detail: "Failed reading xAI audio",
                }),
            ),
          );
          return {
            audioBase64: Buffer.from(buf).toString("base64"),
            mimeType: "audio/mpeg",
            provider: "xai" as const,
            voice,
          };
        }

        if (!localBaseUrl) {
          return yield* new SpeechSynthesizeError({ reason: "unconfigured" });
        }
        const model = env.model.trim() || DEFAULT_LOCAL_TTS_MODEL;
        const voice = (input.voice || envVoice || DEFAULT_LOCAL_TTS_VOICE).trim();
        const localKey = env.localApiKey.trim();
        let req = HttpClientRequest.post(`${localBaseUrl}/v1/audio/speech`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            model,
            voice,
            input: spoken,
            response_format: "mp3",
          }),
        );
        if (localKey) {
          req = req.pipe(HttpClientRequest.bearerToken(Redacted.make(localKey)));
        }
        const response = yield* execute(req).pipe(
          Effect.mapError(
            () =>
              new SpeechSynthesizeError({
                reason: "unavailable",
                detail: "Local TTS endpoint unreachable",
              }),
          ),
        );
        if (response.status < 200 || response.status >= 300) {
          return yield* new SpeechSynthesizeError({
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : "unavailable",
            detail: `Local TTS HTTP ${response.status}`,
          });
        }
        const buf = yield* response.arrayBuffer.pipe(
          Effect.mapError(
            () =>
              new SpeechSynthesizeError({
                reason: "unavailable",
                detail: "Failed reading local TTS audio",
              }),
          ),
        );
        return {
          audioBase64: Buffer.from(buf).toString("base64"),
          mimeType: "audio/mpeg",
          provider: "local" as const,
          voice,
        };
      },
      (effect) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "75 seconds",
            orElse: () =>
              Effect.fail(
                new SpeechSynthesizeError({
                  reason: "unavailable",
                  detail: "TTS request timed out",
                }),
              ),
          }),
        ),
    );
    return CloudSpeech.of({ configured, models, setKey, transcribe, synthesize });
  }),
);
