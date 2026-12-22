import { spawn } from "node:child_process";
import type { Session, SessionEvent } from "@fry/core";

export interface NotifyConfig {
  /** Notify when a turn that took at least this many seconds finishes. Default 30. */
  minSeconds?: number;
  /** Also notify when Fry is waiting for an approval. Default true. */
  approvals?: boolean;
}

type Send = (title: string, body: string) => void;

/** A balloon by the clock. The words come in through the environment: they are never part of a script. */
const TOAST =
  "Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(5000, $env:FRY_TITLE, ($env:FRY_BODY + ' '), 'None'); Start-Sleep 6; $n.Dispose()";

/** Desktop notification through notify-send (Linux) or osascript (macOS), plus a terminal bell. */
export function desktopNotifier(write: (s: string) => void = (s) => process.stdout.write(s)): Send {
  return (title, body) => {
    write("\u0007");
    const [cmd, args] =
      process.platform === "darwin"
        ? ["osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`]]
        : process.platform === "win32"
          ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", TOAST]]
          : ["notify-send", ["--app-name=Fry", title, body]];
    try {
      const child = spawn(cmd, args as string[], process.platform === "win32" ? { stdio: "ignore", windowsHide: true, env: { ...process.env, FRY_TITLE: title, FRY_BODY: body } } : { stdio: "ignore", detached: true });
      child.on("error", () => {});
      child.unref();
    } catch {
      // No notifier installed: the bell is enough.
    }
  };
}

/**
 * Tell the user when a long turn finishes or an approval is waiting, so they can look away
 * while Fry works. Returns the unsubscribe function.
 */
export function watchForNotifications(session: Session, config: NotifyConfig = {}, send: Send = desktopNotifier()): () => void {
  const minMs = (config.minSeconds ?? 30) * 1000;
  let startedAt: number | undefined;
  let lastText = "";
  return session.subscribe((event: SessionEvent) => {
    switch (event.type) {
      case "user.message":
        startedAt ??= Date.now();
        break;
      case "assistant.message":
        lastText = event.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim() || lastText;
        break;
      case "turn.idle": {
        const took = startedAt === undefined ? 0 : Date.now() - startedAt;
        startedAt = undefined;
        if (took >= minMs) send("Fry finished", firstLine(lastText) || `Done after ${Math.round(took / 1000)}s.`);
        lastText = "";
        break;
      }
      case "permission.requested":
        if (config.approvals !== false) send("Fry needs approval", event.request.title);
        break;
      case "question.asked":
        if (config.approvals !== false) send(event.request.plan ? "Fry has a plan" : "Fry asks", event.request.questions[0]?.question ?? "");
        break;
      case "budget.warning":
        send("Fry budget", `${Math.round(event.share * 100)}% used (${event.detail}).`);
        break;
      default:
        break;
    }
  });
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}
