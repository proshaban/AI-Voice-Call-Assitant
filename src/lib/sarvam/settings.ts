import { z } from "zod";
import { BULBUL_V3_VOICES, BULBUL_V4_VOICES } from "./voices.js";

/** Everything an admin can change about the Sarvam pipeline, with its limits. */

const STT_LANGUAGES = [
  "auto", "hi-IN", "en-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "or-IN", "pa-IN", "ta-IN",
  "te-IN", "as-IN", "ur-IN", "ne-IN", "kok-IN", "ks-IN", "sd-IN", "sa-IN", "sat-IN", "mni-IN",
  "brx-IN", "mai-IN", "doi-IN",
] as const;
// Speech-to-text calls Odia "or-IN", text-to-speech calls it "od-IN".
const TTS_LANGUAGES = [
  "hi-IN", "en-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN", "pa-IN", "ta-IN", "te-IN",
] as const;

const STT_MODELS = ["saaras:v4", "saaras:v3-realtime"] as const;
const STT_MODES = ["codemix", "transcribe", "translate", "verbatim", "translit"] as const;
const STREAM_TYPES = ["balanced", "fast", "simulated"] as const;
const LLM_MODELS = ["sarvam-105b", "sarvam-105b-conversations"] as const;
const REASONING = ["off", "low", "medium", "high"] as const;
const TTS_MODELS = ["bulbul:v4-flash", "bulbul:v3"] as const;

/** Reasoning tokens count toward maxTokens, so a small limit gives empty replies. */
const MIN_TOKENS_WITH_REASONING = 1024;

const LIMITS = {
  stt: {
    threshold: [0, 1],
    prefixPaddingMs: [0, 2000],
    silenceDurationMs: [100, 5000],
    minSpeechDurationMs: [0, 2000],
  },
  llm: { temperature: [0, 2], maxTokens: [64, 4096] },
  tts: {
    pace: [0.5, 2],
    pitch: [-0.5, 0.5],
    loudness: [0.1, 2.5],
    temperature: [0.01, 1],
    minBufferSize: [30, 200],
    maxChunkLength: [50, 500],
  },
} as const;

const num = ([min, max]: readonly [number, number]) => z.number().min(min).max(max);
const int = (range: readonly [number, number]) => num(range).int();

export const settingsSchema = z
  .strictObject({
    stt: z.strictObject({
      model: z.enum(STT_MODELS),
      languageCode: z.enum(STT_LANGUAGES),
      mode: z.enum(STT_MODES),
      streamType: z.enum(STREAM_TYPES),
      threshold: num(LIMITS.stt.threshold),
      prefixPaddingMs: int(LIMITS.stt.prefixPaddingMs),
      silenceDurationMs: int(LIMITS.stt.silenceDurationMs),
      minSpeechDurationMs: int(LIMITS.stt.minSpeechDurationMs),
      keyterms: z.array(z.string().trim().min(1).max(64)).max(50),
      prompt: z.string().max(1000),
    }),
    llm: z.strictObject({
      model: z.enum(LLM_MODELS),
      temperature: num(LIMITS.llm.temperature),
      maxTokens: int(LIMITS.llm.maxTokens),
      reasoningEffort: z.enum(REASONING),
    }),
    tts: z.strictObject({
      model: z.enum(TTS_MODELS),
      speaker: z.string().regex(/^[a-z0-9_]{2,64}$/),
      languageCode: z.enum(TTS_LANGUAGES),
      pace: num(LIMITS.tts.pace),
      pitch: num(LIMITS.tts.pitch),
      loudness: num(LIMITS.tts.loudness),
      temperature: num(LIMITS.tts.temperature),
      minBufferSize: int(LIMITS.tts.minBufferSize),
      maxChunkLength: int(LIMITS.tts.maxChunkLength),
      enablePreprocessing: z.boolean(),
    }),
  })
  .superRefine((s, ctx) => {
    const issue = (path: string[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    if (s.stt.keyterms.length && s.stt.model !== "saaras:v4") {
      issue(["stt", "keyterms"], "keyterms work only with saaras:v4");
    }
    if (s.llm.reasoningEffort !== "off") {
      if (s.llm.model === "sarvam-105b-conversations") {
        issue(["llm", "reasoningEffort"], "sarvam-105b-conversations has no reasoning: use off");
      } else if (s.llm.maxTokens < MIN_TOKENS_WITH_REASONING) {
        issue(
          ["llm", "maxTokens"],
          `must be at least ${MIN_TOKENS_WITH_REASONING} when reasoning is on, or replies come back empty`,
        );
      }
    }
    // The two models share no voices: v3 uses plain names, v4 uses name_language_style.
    if (s.tts.model === "bulbul:v3" && !BULBUL_V3_VOICES.includes(s.tts.speaker)) {
      issue(["tts", "speaker"], `${s.tts.speaker} is not a bulbul:v3 voice`);
    }
    if (s.tts.model === "bulbul:v4-flash" && !s.tts.speaker.includes("_")) {
      issue(["tts", "speaker"], `${s.tts.speaker} is not a bulbul:v4-flash voice`);
    }
  });

export type SarvamSettings = z.infer<typeof settingsSchema>;
export type SettingsPatch = { [K in keyof SarvamSettings]?: Partial<SarvamSettings[K]> };

/** Values from the recorded Sarvam test calls that had no empty replies. */
export const DEFAULT_SETTINGS: SarvamSettings = {
  stt: {
    model: "saaras:v4",
    languageCode: "hi-IN",
    mode: "codemix",
    streamType: "balanced",
    threshold: 0.3,
    prefixPaddingMs: 300,
    silenceDurationMs: 600,
    minSpeechDurationMs: 250,
    keyterms: [],
    prompt: "",
  },
  llm: { model: "sarvam-105b", temperature: 0.3, maxTokens: 512, reasoningEffort: "off" },
  tts: {
    model: "bulbul:v4-flash",
    speaker: "tarun_hi_sales",
    languageCode: "hi-IN",
    pace: 1.1,
    pitch: 0,
    loudness: 1,
    temperature: 0.6,
    minBufferSize: 30,
    maxChunkLength: 150,
    enablePreprocessing: true,
  },
};

export class SettingsError extends Error {}

/** Puts a partial change on top of full settings and checks the result. */
export function applyPatch(base: SarvamSettings, patch: unknown): SarvamSettings {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new SettingsError("settings must be an object with stt, llm and/or tts");
  }
  const merged: Record<string, unknown> = { ...base };
  for (const [section, value] of Object.entries(patch)) {
    const current = base[section as keyof SarvamSettings];
    merged[section] =
      current && typeof value === "object" && value !== null && !Array.isArray(value)
        ? { ...current, ...value }
        : value;
  }
  const result = settingsSchema.safeParse(merged);
  if (!result.success) {
    throw new SettingsError(
      result.error.issues
        .map((i) => (i.path.length ? `${i.path.join(".")}: ` : "") + i.message)
        .join("; "),
    );
  }
  return result.data;
}

export const isKnownVoice = (speaker: string) =>
  BULBUL_V3_VOICES.includes(speaker) || BULBUL_V4_VOICES.includes(speaker);

/** Choices and limits for the admin panel's form. */
export const SETTINGS_OPTIONS = {
  stt: {
    models: STT_MODELS,
    languages: STT_LANGUAGES,
    modes: STT_MODES,
    streamTypes: STREAM_TYPES,
    limits: { ...LIMITS.stt, keyterms: { max: 50, maxLength: 64 } },
  },
  llm: {
    models: LLM_MODELS,
    reasoningEfforts: REASONING,
    minTokensWithReasoning: MIN_TOKENS_WITH_REASONING,
    limits: LIMITS.llm,
  },
  tts: {
    models: TTS_MODELS,
    languages: TTS_LANGUAGES,
    voices: { "bulbul:v4-flash": BULBUL_V4_VOICES, "bulbul:v3": BULBUL_V3_VOICES },
    limits: LIMITS.tts,
  },
  defaults: DEFAULT_SETTINGS,
};
