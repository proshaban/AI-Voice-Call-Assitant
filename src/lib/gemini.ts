import {
  GoogleGenAI,
  Modality,
  StartSensitivity,
  EndSensitivity,
  ThinkingLevel,
} from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");

const ai = new GoogleGenAI({ apiKey });

// Same live model + voice as the TSK Backend calls module
const LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || "gemini-3.1-flash-live-preview";
const GEMINI_VOICE = process.env.GEMINI_VOICE || "Charon";

export type LiveTurn = { role: "user" | "model"; text: string };

export type LiveSessionHandle = {
  sendAudioChunk: (pcm16kBase64: string) => void;
  /** Injects a text turn (e.g. "the line dropped — save the summary now"). */
  sendText: (text: string) => void;
  close: () => void;
};

type LiveSessionCallbacks = {
  onAudio: (pcm24kBase64: string) => void;
  /** Model was interrupted by the caller — flush any buffered playback. */
  onInterrupted: () => void;
  onTranscriptTurn: (turn: LiveTurn) => void;
  onClose: () => void;
  onError: (err: unknown) => void;
};

/**
 * A single Gemini Live function-calling tool: the declaration is what the
 * model sees (name/description/params), the handler is what actually runs
 * locally when the model decides to call it.
 */
export type LiveTool = {
  declaration: Record<string, unknown>;
  handler: (args: Record<string, any>) => Promise<Record<string, unknown>>;
};

/**
 * Opens a Gemini Live session for one phone call, wired up with
 * function-calling tools (book_appointment / hangup_call).
 */
export async function startLiveSession(
  systemPrompt: string,
  callbacks: LiveSessionCallbacks,
  tools: LiveTool[] = [],
): Promise<LiveSessionHandle> {
  const toolHandlers = new Map(tools.map((t) => [t.declaration.name as string, t.handler]));

  let session: any;

  session = await ai.live.connect({
    model: LIVE_MODEL,
    // Mirrors the TSK Backend Gemini setup: Charon voice, minimal thinking,
    // and high-sensitivity voice-activity detection for snappy turn-taking.
    config: {
      responseModalities: [Modality.AUDIO],
      systemInstruction: systemPrompt,
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } },
      },
      thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
          endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
          prefixPaddingMs: 20,
          silenceDurationMs: 100,
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      ...(tools.length
        ? { tools: [{ functionDeclarations: tools.map((t) => t.declaration) }] }
        : {}),
    },
    callbacks: {
      onmessage: async (message: any) => {
        try {
          // Caller spoke over the model — clear queued audio downstream
          if (message?.serverContent?.interrupted) {
            callbacks.onInterrupted();
          }

          // Audio output from the model
          const audioPart = message?.serverContent?.modelTurn?.parts?.find(
            (p: any) => p.inlineData?.mimeType?.startsWith("audio/"),
          );
          if (audioPart?.inlineData?.data) {
            callbacks.onAudio(audioPart.inlineData.data);
          }

          // Transcripts (kept for post-call logging)
          const inputTranscript = message?.serverContent?.inputTranscription?.text;
          if (inputTranscript) {
            callbacks.onTranscriptTurn({ role: "user", text: inputTranscript });
          }
          const outputTranscript = message?.serverContent?.outputTranscription?.text;
          if (outputTranscript) {
            callbacks.onTranscriptTurn({ role: "model", text: outputTranscript });
          }

          // Tool calls — the model wants to run one of our functions
          const functionCalls = message?.toolCall?.functionCalls;
          if (functionCalls?.length) {
            const functionResponses = await Promise.all(
              functionCalls.map(async (fc: any) => {
                const handler = toolHandlers.get(fc.name);
                let response: Record<string, unknown>;
                if (!handler) {
                  response = { error: `Unknown tool: ${fc.name}` };
                } else {
                  try {
                    response = await handler(fc.args ?? {});
                  } catch (err) {
                    response = { error: (err as Error).message };
                  }
                }
                return { id: fc.id, name: fc.name, response };
              }),
            );
            session.sendToolResponse({ functionResponses });
          }
        } catch (err) {
          callbacks.onError(err);
        }
      },
      onclose: () => callbacks.onClose(),
      onerror: (err: unknown) => callbacks.onError(err),
    },
  });

  return {
    sendAudioChunk: (pcm16kBase64: string) => {
      session.sendRealtimeInput({
        audio: { data: pcm16kBase64, mimeType: "audio/pcm;rate=16000" },
      });
    },
    sendText: (text: string) => {
      try {
        session.sendClientContent({
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        });
      } catch {
        // session already closed — ignore
      }
    },
    close: () => {
      try {
        session.close();
      } catch {
        // already closed — ignore
      }
    },
  };
}
