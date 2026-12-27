import { sarvamHttpBase } from "./config.js";
import type { SarvamSettings } from "./settings.js";

/** Streaming chat completions with tool calls. */

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ToolDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

/** Longest wait for the next piece of a reply. */
const STALL_MS = 8000;

export async function streamChat(opts: {
  apiKey: string;
  settings: SarvamSettings["llm"];
  messages: ChatMessage[];
  tools: ToolDeclaration[];
  signal: AbortSignal;
  onText: (delta: string) => void;
}): Promise<{ toolCalls: ToolCall[] }> {
  const { settings } = opts;
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(new Error("Sarvam chat timed out")), STALL_MS);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Error("Sarvam chat timed out")), STALL_MS);
  };

  try {
    const res = await fetch(`${sarvamHttpBase()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-subscription-key": opts.apiKey },
      body: JSON.stringify({
        model: settings.model,
        messages: opts.messages,
        temperature: settings.temperature,
        max_tokens: settings.maxTokens,
        // null turns reasoning off; leaving the field out would turn it on.
        reasoning_effort: settings.reasoningEffort === "off" ? null : settings.reasoningEffort,
        stream: true,
        ...(opts.tools.length
          ? { tools: opts.tools.map((t) => ({ type: "function", function: t })) }
          : {}),
      }),
      signal: AbortSignal.any([opts.signal, stalled.signal]),
    });
    if (!res.ok || !res.body) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`Sarvam chat failed (${res.status}): ${detail}`);
    }

    const calls: ToolCall[] = [];
    const decoder = new TextDecoder();
    let pending = "";

    const handleLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      const chunk = JSON.parse(data);
      if (chunk.error) throw new Error(`Sarvam chat: ${chunk.error.message ?? "stream error"}`);
      const delta = chunk.choices?.[0]?.delta; // the last chunk has no choices
      if (!delta) return;
      if (delta.content) opts.onText(delta.content);
      for (const part of delta.tool_calls ?? []) {
        const call = (calls[part.index ?? 0] ??= {
          id: "",
          type: "function",
          function: { name: "", arguments: "" },
        });
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name = part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
      }
    };

    for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
      alive();
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop()!;
      lines.forEach(handleLine);
    }
    handleLine(pending);

    const toolCalls = calls.filter((c) => c?.function.name);
    toolCalls.forEach((c, i) => (c.id ||= `call_${Date.now()}_${i}`));
    return { toolCalls };
  } finally {
    clearTimeout(timer);
  }
}
