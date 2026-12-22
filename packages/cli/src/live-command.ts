import type { LiveHost, Session } from "@fry/core";
import { type FryLive, type HelperApi, type LiveConfig, parseApps, type Speaker, startLive, systemSpeaker, type Transcriber, VoiceControl, type VoiceIntent, type VoiceMode } from "@fry/live";
import type { LiveControl } from "@fry/tui";

const SUBCOMMANDS = new Set(["pause", "resume", "stop", "apps", "status"]);
const GROUP = "live";
const mac = process.platform === "darwin";
const example = mac ? "safari,notes" : "firefox,files";
/** The user's hand is still on the keyboard or mouse from asking, or from answering an approval. */
const ASKED_MS = 700;
const ANSWERED_MS = 1500;

export interface LiveControlOptions {
  dataDir: string;
  config?: LiveConfig;
  /** fry live --test-session: drive a new private GNOME session, not the desktop. */
  testSession?: boolean;
  /** Where to say things outside a command's answer (the helper stopped, a pause). */
  notice?(text: string): void;
  /** A helper already running (tests). */
  helper?: HelperApi;
  /** "talk" from the overlay's menu or hotkey (voice, §14.3). */
  onCommand?(command: string): void;
  /** Speech to text for voice, made when voice is turned on; throws to say what is missing. */
  transcriber?(): Transcriber;
  /** Reads replies aloud when live.voice.speak is on; the system's speech when unset. */
  speaker?: Speaker;
  /** Something was heard (shown in the terminal as spoken). */
  heard?(text: string, intent: VoiceIntent): void;
}

const MODES = new Set<VoiceMode>(["wake", "open", "talk"]);

/**
 * Fry Live for one terminal (Phase 8 §12): starts on `/live <apps>` or `fry live`, adds the
 * live tools to the session shown, and takes them away again when it stops.
 */
export type LiveControlHandle = LiveControl & {
  running(): boolean;
  /** The session that has the live tools, while live control is on. */
  session(): Session | undefined;
  voiceControl(): VoiceControl | undefined;
  voice(arg: string, session?: Session): ReturnType<NonNullable<LiveControl["voice"]>>;
};

export function liveControl(opts: LiveControlOptions): LiveControlHandle {
  let live: FryLive | undefined;
  let session: Session | undefined;
  let unwatch: (() => void) | undefined;
  let voice: VoiceControl | undefined;
  let notBefore = 0;
  const grace = (ms: number) => (notBefore = Math.max(notBefore, Date.now() + ms));
  const voiceConfig = opts.config?.voice ?? {};
  /** Approvals go to the overlay's bar too; whichever answer comes first wins (§14.2). */
  const watch = (target: Session) => {
    unwatch?.();
    unwatch = target.subscribe((e) => {
      if (!live) return;
      if (e.type === "permission.requested") live.controller.ask(e.request.callId, `${e.request.title}${e.request.gate ? `\n(${e.request.gate})` : ""}`);
      else if (e.type === "permission.resolved") {
        grace(ANSWERED_MS);
        live.controller.answered(e.callId);
      } else if (e.type === "user.message") grace(ASKED_MS);
      else if (e.type === "assistant.message" && e.stopReason === "stop" && voice) {
        const text = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
        if (text.trim()) void voice.speak(text);
      }
    });
  };
  const listeners: (() => void)[] = [];
  const changed = () => {
    for (const l of listeners) l();
  };

  const voiceOff = async () => {
    const was = voice;
    voice = undefined;
    await was?.close();
    changed();
  };

  const voiceOn = async (): Promise<string> => {
    if (!live) return "Start live control first: /live <apps>, then /voice on.";
    if (voice) return `Voice is already on (${voice.status().mode} mode).`;
    const transcriber = opts.transcriber?.();
    if (!transcriber) throw new Error("Voice needs speech to text: set live.voice.stt (see docs/user/live.md).");
    const started = live;
    const control = new VoiceControl(
      started.helper,
      transcriber,
      {
        busy: () => session?.busy === true,
        pendingApproval: () => session?.pendingApprovals[0]?.callId,
        hold: () => started.controller.hold(),
        interrupt: () => session?.abort(),
        respond: (id, decision, feedback) => session?.respond(id, { decision: decision === "allow" ? "allow-once" : "deny", ...(feedback ? { feedback } : {}) }),
        send: (text) => void session?.prompt(text),
        command: (c) => {
          if (c === "pause") started.controller.pause("paused by voice");
          else if (c === "resume") void started.controller.resume().catch((e: unknown) => opts.notice?.(e instanceof Error ? e.message : String(e)));
          else void end();
        },
      },
      {
        ...voiceConfig,
        speaker: opts.speaker ?? systemSpeaker(started.helper),
        heard: (text, intent) => opts.heard?.(text, intent),
        notice: (text) => opts.notice?.(text),
      },
    );
    await control.start();
    voice = control;
    changed();
    const mode = control.status().mode;
    const wake = voiceConfig.wakeWord ?? "Fry";
    const how =
      mode === "wake"
        ? `Start with "${wake}": "${wake}, open the settings". A bare "yes" or "no" answers an approval.`
        : mode === "talk"
          ? `Press ${mac ? "Control+Option+Command" : "Super+Alt"}+Space (or /voice talk), then speak.`
          : "Everything heard goes to Fry.";
    return `Voice is on, using ${transcriber.name}. ${how} Speaking while Fry works holds its next step.`;
  };

  const end = async () => {
    await voiceOff();
    const was = live;
    live = undefined;
    unwatch?.();
    unwatch = undefined;
    session?.detachTools(GROUP);
    changed();
    await was?.close();
  };

  const start = async (apps: string[] | "all", target: Session) => {
    const started = await startLive({
      dataDir: opts.dataDir,
      apps,
      ...(opts.config ? { config: opts.config } : {}),
      ...(opts.testSession ? { testSession: true } : {}),
      ...(opts.helper ? { helper: opts.helper } : {}),
      // Claude Code takes pictures in a tool's result, whatever Fry knows of its model.
      imagesAllowed: () => session?.model.images === true || (session?.model.provider === "agent" && session.attachedToolsReach() === true),
      onStatus: (s) => {
        changed();
        // Stopped from the desktop or the helper died: the tools go with it.
        if (s.state === "stopped" && live) {
          opts.notice?.(`Live control stopped${s.reason && s.reason !== "stopped" ? `: ${s.reason}` : ""}.`);
          void end();
        }
      },
      working: () => session === undefined || (session.busy && session.pendingApprovals.length === 0 && Date.now() >= notBefore),
      onProgress: (text) => opts.notice?.(text),
      onAnswer: (id, decision) => session?.respond(id, { decision: decision === "allow" ? "allow-once" : "deny" }),
      onCommand: (command) => {
        if (command === "talk" && voice) voice.talk();
        opts.onCommand?.(command);
      },
      extraStatus: () => {
        const cost = session?.stats().total.cost ?? 0;
        return { ...(cost > 0 ? { cost: `$${cost.toFixed(cost < 1 ? 3 : 2)}` } : {}), ...(voice ? { voice: voice.status().mode } : {}) };
      },
      onPause: (reason) => {
        // The user has the mouse or keyboard: Fry stops at once and waits.
        session?.abort();
        opts.notice?.(`Live control paused: ${reason}. /live resume when Fry should carry on.`);
      },
    });
    live = started;
    session = target;
    target.attachTools(GROUP, started.tools, started.prompt);
    watch(target);
    changed();
    const where = started.privateSession
      ? `a private test session (nothing on your desktop). Apps open there with live_apps; its screen is ${started.privateSession.env.WAYLAND_DISPLAY}.`
      : mac
        ? "your desktop. Moving the mouse or typing while Fry works pauses it; Esc stops a turn."
        : "your desktop. The first action shows GNOME's screen-sharing dialog: choose Share and turn on remote interaction. Moving the mouse or typing pauses Fry; Esc stops a turn.";
    const overlay = started.overlay && mac ? " Each step is marked on the screen before it happens; the menu bar shows Fry's state. Control+Option+Command+P pauses, +Escape stops." : started.overlay ? " The overlay shows each step before it happens; Super+Alt+P pauses, Super+Alt+Escape stops." : started.privateSession ? "" : " `fry live --install-overlay` adds marks on the screen, a status bar and hotkeys.";
    const takeover = started.takeover ? "" : " This desktop does not report input, so taking over is not noticed: use /live pause.";
    return `Fry Live is on for ${apps === "all" ? "all apps" : apps.join(", ")}, on ${where} Fry always asks before sending, deleting, paying or changing settings.${overlay}${takeover}`;
  };

  return {
    running: () => live !== undefined,
    session: () => (live ? session : undefined),
    voiceControl: () => voice,
    async voice(arg) {
      const word = arg.trim().toLowerCase() || "status";
      if (word === "on") return { level: "success", text: await voiceOn() };
      if (word === "off") {
        if (!voice) return { level: "info", text: "Voice is off." };
        await voiceOff();
        return { level: "info", text: "Voice is off. The microphone is closed." };
      }
      if (!voice) return { level: "info", text: word === "status" ? "Voice is off. /voice on starts it while live control is on." : "Voice is off. /voice on first." };
      if (word === "talk") {
        voice.talk();
        return { level: "info", text: "Listening for the next thing you say." };
      }
      if (MODES.has(word as VoiceMode)) {
        voice.setMode(word as VoiceMode);
        return { level: "info", text: `Voice mode: ${word}.` };
      }
      if (word === "status") {
        const s = voice.status();
        return { level: "info", text: `Voice is on: ${s.mode} mode${s.armed ? ", listening for the next utterance" : ""}, ${s.transcriber}, ${s.heard} heard${s.lastSttMs !== undefined ? `, the last took ${s.lastSttMs} ms to read` : ""}.` };
      }
      return { level: "info", text: "/voice on | off | talk | status | wake | open" };
    },
    async command(arg, target) {
      const word = arg.trim().split(/\s+/)[0] ?? "";
      if (!live) {
        if (SUBCOMMANDS.has(word)) return { level: "info", text: `Live control is off. /live <apps|all> starts it, e.g. /live ${example}.` };
        const apps = arg.trim() ? parseApps(arg) : opts.config?.apps;
        if (!apps || (apps !== "all" && apps.length === 0)) return { level: "info", text: `Name the apps Fry may use: /live ${example}, or /live all.` };
        const reach = target.attachedToolsReach();
        if (reach !== true) return { level: "warning", text: reach };
        return { level: "success", text: await start(apps, target) };
      }
      if (!SUBCOMMANDS.has(word)) return { level: "info", text: "Live control is already on. /live apps <a,b> changes the apps; /live stop ends it." };
      if (word === "stop") {
        await end();
        return { level: "info", text: "Live control stopped; the live tools are gone from this session." };
      }
      return { level: "info", text: await live.command(arg) };
    },
    status: () => {
      const s = live?.statusText();
      return s && voice ? `${s} · voice` : s;
    },
    onChange: (listener) => void listeners.push(listener),
    switched(previous, next) {
      if (!live) return;
      previous.detachTools(GROUP);
      next.attachTools(GROUP, live.tools, live.prompt);
      session = next;
      watch(next);
    },
    close: end,
  };
}

/**
 * What a workflow's `live:` step uses (Phase 8 §14.5): this terminal's live control, for the
 * step's session, stopped when the step ends. The engine has already asked the user.
 */
export function liveWorkflowHost(control: LiveControlHandle): LiveHost {
  return {
    async start(apps, session) {
      if (control.running()) throw new Error("live control is already on in this terminal: /live stop first, or drop live: from the step");
      const out = await control.command(apps === "all" ? "all" : apps.join(","), session);
      if (!control.running()) throw new Error(out.text);
      return async () => {
        await control.command("stop", session);
      };
    },
  };
}
