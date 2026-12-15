/**
 * Replies for the offline demo model. It needs no API key, streams at a realistic pace,
 * and exercises every part of the renderer: thinking, headings, lists, tables and code.
 */
export function demoReply(userText: string, turn: number): { thinking: string; text: string } {
  const asked = userText.replace(/<environment>[\s\S]*?<\/environment>\s*/g, "").trim();
  const quoted = asked.length > 120 ? `${asked.slice(0, 117)}...` : asked;

  const thinking = [
    `The user wrote: "${quoted}".`,
    "I am the offline demo model, so I cannot actually answer this.",
    "The useful thing is to show what Fry renders and how to connect a real model.",
  ].join(" ");

  if (turn > 1) {
    return {
      thinking,
      text: [
        `You said: **${escapeMd(quoted)}**`,
        "",
        `That's message ${turn} in this session. Everything you see here is replayed from the session log, so \`fry replay\` shows it again exactly.`,
        "",
        "Connect a real model to get real answers:",
        "",
        "```bash",
        "export ANTHROPIC_API_KEY=...   # Claude",
        "export GEMINI_API_KEY=...      # Gemini",
        "fry --model sonnet",
        "```",
      ].join("\n"),
    };
  }

  return {
    thinking,
    text: [
      "## Hello from Fry",
      "",
      `You said: **${escapeMd(quoted)}**`,
      "",
      "This is the **offline demo model**. It streams a scripted reply so you can see the terminal UI without an API key.",
      "",
      "What this build already does:",
      "",
      "- Streams replies with flicker-free, differential rendering",
      "- Writes every message to a SQLite event log you can **resume** and **replay**",
      "- Tracks tokens, prompt-cache hits and cost per turn",
      "",
      "| Model | How to use it |",
      "|---|---|",
      "| Claude | set `ANTHROPIC_API_KEY`, then `fry --model sonnet` |",
      "| Gemini | set `GEMINI_API_KEY`, then `fry --model gemini` |",
      "",
      "```ts",
      "// Every turn is rebuilt from the log before it is sent:",
      "const messages = projectConversation(log.events(sessionId));",
      "```",
      "",
      "Type another message, or `/help` for commands.",
    ].join("\n"),
  };
}

function escapeMd(text: string): string {
  return text.replace(/([*_`\\[\]])/g, "\\$1");
}
