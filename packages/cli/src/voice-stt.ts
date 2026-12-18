import { apiTranscriber, commandTranscriber, type SttConfig, type Transcriber } from "@fry/live";

/**
 * Speech to text for voice (Phase 8 §14.3), from `live.voice.stt`:
 * - `command`: a local program such as whisper.cpp; nothing leaves the machine.
 * - `api` with `baseUrl`: a local or self-hosted OpenAI-compatible server; a key only if set.
 * - `api` without one: OpenAI (`gpt-4o-mini-transcribe`) or Groq (`whisper-large-v3-turbo`),
 *   with the key from the environment or `fry auth`. OpenAI is used when both keys are there.
 */
export function voiceTranscriber(stt: SttConfig | undefined, key: (provider: "openai" | "groq") => string | undefined): Transcriber {
  const cfg = stt ?? {};
  if (cfg.backend === "command" || (!cfg.backend && cfg.command)) {
    if (!cfg.command?.length) throw new Error('live.voice.stt.command is not set: e.g. ["whisper-cli", "-m", "/path/ggml-base.en.bin", "-nt", "-f", "{file}"].');
    return commandTranscriber(cfg.command);
  }
  const language = cfg.language ? { language: cfg.language } : {};
  if (cfg.baseUrl) {
    const apiKey = cfg.provider ? key(cfg.provider) : undefined;
    return apiTranscriber({ baseUrl: cfg.baseUrl, ...(cfg.model ? { model: cfg.model } : { model: "whisper-1" }), ...(apiKey ? { apiKey } : {}), ...language });
  }
  const provider = cfg.provider ?? (key("openai") ? "openai" : key("groq") ? "groq" : undefined);
  const apiKey = provider ? key(provider) : undefined;
  if (!provider || !apiKey) {
    throw new Error(
      `Voice needs speech to text. Either save a key with \`fry auth set ${cfg.provider ?? "openai"}\`${cfg.provider ? "" : " (or groq)"}, point live.voice.stt.baseUrl at a local whisper server, or set live.voice.stt.command to a local program such as whisper.cpp.`,
    );
  }
  return apiTranscriber({ provider, apiKey, ...(cfg.model ? { model: cfg.model } : {}), ...language });
}
