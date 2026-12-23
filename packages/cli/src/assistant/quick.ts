import { normalizeSpeech } from "@fry/live";
import type { MediaKey } from "./system.js";
import { findTask } from "./tasks.js";

/**
 * Commands understood without a model (Phase 10 §5). A rule must match the whole sentence, so
 * "write that the volume went down" is not one. What matches nothing goes to the model.
 */
export type Quick =
  | { do: "time" | "date" | "battery" | "briefing" | "help" | "lock" | "sleep" | "timers" | "cancel-timers" }
  | { do: "volume"; by?: number; to?: number; mute?: boolean }
  | { do: "media"; key: MediaKey }
  | { do: "open"; what: string }
  | { do: "search"; query: string }
  | { do: "timer"; ms: number; about?: string }
  /** One of tasks.ts, by its id. */
  | { do: "task"; task: string }
  /** A web address the model opened before for the same words. */
  | { do: "url"; url: string }
  | { do: "remember"; what: string }
  | { do: "teach"; said: string; means: string }
  /** Keep how the last task was done, as a routine. */
  | { do: "keep"; as?: string }
  /** The user shows how something is done. */
  | { do: "watch"; what: string }
  /** The conversation goes to the phone, or what is open elsewhere comes here. */
  | { do: "move"; to: "phone" | "here" }
  | { do: "learned" | "forget-all" | "take-back" };

const NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty five": 45, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, "a hundred": 100, "one hundred": 100 };
const NUMBER = `\\d+|${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join("|")}`;
const UNITS: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000 };
const LENGTH = `(?:half an hour|(?:${NUMBER}) (?:second|minute|hour)s?(?: and a half)?)`;

const value = (word: string) => NUMBERS[word] ?? Number(word);

function length(words: string): number {
  if (words === "half an hour") return 30 * 60_000;
  const m = new RegExp(`^(${NUMBER}) (second|minute|hour)s?( and a half)?$`).exec(words)!;
  const unit = UNITS[m[2]!]!;
  return value(m[1]!) * unit + (m[3] ? unit / 2 : 0);
}

const POLITE = /^(?:please |can you |could you |would you |will you |i want you to |go ahead and )+| (?:please|for me|now|right now|thanks|thank you)$/g;

/** "Open Spotify and turn the volume up": each part must be one, else the model gets the whole. */
export function quickCommands(text: string): Quick[] | undefined {
  const whole = quickCommand(text);
  // "Remember that..." and "when I say..." take the rest of the sentence, whatever is in it.
  if (whole) return [whole];
  const parts = text.split(/\s*(?:,\s*(?:and\s+)?(?:then\s+)?|;\s*|\s+and\s+(?:then\s+)?|\s+then\s+)/i).filter((p) => p.trim());
  if (parts.length < 2 || parts.length > 4) return undefined;
  // "Open Spotify and Mail": a name on its own is opened too.
  const all: Quick[] = [];
  for (const part of parts) {
    const q = quickCommand(part) ?? (all.at(-1)?.do === "open" ? quickCommand(`open ${part}`) : undefined);
    if (!q || ["sleep", "briefing", "help", "learned", "forget-all", "teach", "remember", "watch"].includes(q.do)) return undefined;
    all.push(q);
  }
  return all;
}

export function quickCommand(text: string): Quick | undefined {
  let s = normalizeSpeech(text.replace(/%/g, " percent"));
  for (let last = ""; last !== s; ) {
    last = s;
    s = s.replace(POLITE, "").trim();
  }
  let m: RegExpExecArray | null;
  if (/^(?:what time is it|what's the time|what is the time|tell me the time|the time|time)$/.test(s)) return { do: "time" };
  if (/^(?:what day is it|what day is it today|what's the date|what is the date|what's today's date|what is today's date|what date is it|today's date)$/.test(s)) return { do: "date" };
  if (/^(?:how much battery (?:is left|do i have|is there)|battery|battery level|what's the battery|what is the battery level|what's the battery level|how's the battery)$/.test(s)) return { do: "battery" };
  if (/^(?:good morning|brief me|give me a briefing|daily briefing|what's my day like|what does my day look like)$/.test(s)) return { do: "briefing" };
  if (/^(?:what can you do|help|what can i say)$/.test(s)) return { do: "help" };
  if (/^lock (?:the |my )?(?:screen|computer|pc|mac|laptop)$/.test(s)) return { do: "lock" };
  if (/^(?:never mind|nevermind|go to sleep|go back to sleep|that's all|that is all|that will be all|cancel|nothing|bye|goodbye|good night)$/.test(s)) return { do: "sleep" };

  if (/^(?:unmute|turn the sound (?:back )?on|sound on)(?: the (?:sound|volume))?$/.test(s)) return { do: "volume", mute: false };
  if (/^(?:mute|turn the sound off|sound off)(?: the (?:sound|volume|computer))?$/.test(s)) return { do: "volume", mute: true };
  if ((m = new RegExp(`^(?:set|turn|put) (?:the )?volume (?:up |down )?(?:to|at) (${NUMBER})(?: percent)?$`).exec(s) ?? new RegExp(`^volume (${NUMBER})(?: percent)?$`).exec(s))) return { do: "volume", to: value(m[1]!) };
  const by = ` by (${NUMBER})(?: percent)?`;
  if ((m = new RegExp(`^(?:turn (?:the )?volume up|turn up (?:the )?volume|volume up|louder|turn it up|raise the volume|increase the volume)(?:${by})?$`).exec(s))) return { do: "volume", by: m[1] ? value(m[1]) : 10 };
  if ((m = new RegExp(`^(?:turn (?:the )?volume down|turn down (?:the )?volume|volume down|quieter|turn it down|lower the volume|decrease the volume)(?:${by})?$`).exec(s))) return { do: "volume", by: -(m[1] ? value(m[1]) : 10) };

  const music = "(?: the| my)? ?(?:music|song|track|video|media|playback)?";
  if (new RegExp(`^(?:pause|stop)(?: the| my) (?:music|song|track|video|media|playback)$|^pause (?:music|playback)$`).test(s)) return { do: "media", key: "pause" };
  if (new RegExp(`^(?:resume|unpause|continue|play)(?: the| my)? (?:music|song|track|video|media|playback)$`).test(s)) return { do: "media", key: "play" };
  if (new RegExp(`^(?:next|skip|skip this|play the next)${music}$`).test(s)) return { do: "media", key: "next" };
  if (new RegExp(`^(?:previous|go back to the previous|play the previous|last) (?:song|track|video)$`).test(s)) return { do: "media", key: "previous" };

  if (/^(?:what timers are (?:running|on|set)|how much time is left|how long is left|how long left|show (?:my |the )?timers)(?: on (?:the|my) timer)?$/.test(s)) return { do: "timers" };
  if (/^(?:cancel|stop|clear|delete) (?:the |my |all |all my |all the )?(?:timers?|reminders?|alarms?)$/.test(s)) return { do: "cancel-timers" };
  if ((m = new RegExp(`^(?:set|start) (?:a |the )?(?:timer|countdown) (?:for|of) (${LENGTH})(?: (?:for|called|named) (.+))?$`).exec(s))) return { do: "timer", ms: length(m[1]!), ...(m[2] ? { about: m[2] } : {}) };
  if ((m = new RegExp(`^(?:set|start) (?:a |an )?((?:${NUMBER}) (?:second|minute|hour)) timer(?: for (.+))?$`).exec(s))) return { do: "timer", ms: length(m[1]!), ...(m[2] ? { about: m[2] } : {}) };
  if ((m = new RegExp(`^remind me in (${LENGTH}) (?:to|about|that) (.+)$`).exec(s))) return { do: "timer", ms: length(m[1]!), about: m[2]! };
  if ((m = new RegExp(`^remind me (?:to|about|that) (.+) in (${LENGTH})$`).exec(s))) return { do: "timer", ms: length(m[2]!), about: m[1]! };

  if ((m = /^(?:search|google|look up|search (?:the web|online|google|the internet))(?: for)? (.+)$/.exec(s))) return { do: "search", query: m[1]! };
  if (/^(?:what (?:have you learned|do you know|do you remember) about me|what have you learned)$/.test(s)) return { do: "learned" };
  if (/^forget everything (?:you (?:have )?learned|about me)$/.test(s)) return { do: "forget-all" };
  if ((m = /^(?:when|whenever|if) i say (.+?),? (?:then |you should |i mean |i want you to |that means |it means )?((?:open|play|turn|set|go|search|start|launch|show|close|mute|pause|make|create|write|find|take|lock|put|switch|stop|remind|google|look)\b.+)$/.exec(s))) return { do: "teach", said: m[1]!, means: m[2]! };
  if ((m = /^(?:remember|learn|save|keep) (?:how (?:to do|you did) (?:that|this|it)|how (?:that|this|it) (?:is|was) done|(?:that|this|it) as a routine)(?: (?:as|for when i say|when i say|called) (.+))?$/.exec(s))) return { do: "keep", ...(m[1] ? { as: m[1] } : {}) };
  if ((m = /^(?:watch me|watch how i|let me show you|i'll show you|i will show you)(?: how (?:to|i))?(?: (.+))?$/.exec(s))) return { do: "watch", what: m[1] ?? "" };
  if (/^(?:take (?:that|it) back|undo what you (?:just )?did|undo your last step)$/.test(s)) return { do: "take-back" };
  if (/^(?:send|move|hand|transfer) (?:this|that|it|this (?:chat|conversation|session)) (?:over )?to my phone$|^(?:continue|go on)(?: with (?:this|that|it))? on my phone$/.test(s)) return { do: "move", to: "phone" };
  if (/^(?:continue|go on|carry on|pick up)(?: with)? (?:what i was doing|where i (?:left off|was)|my (?:last )?(?:session|work))(?: (?:here|in the terminal|on my phone|in the browser))?$/.test(s)) return { do: "move", to: "here" };
  if ((m = /^remember (?:that )?(?!to )(.{4,})$/.exec(s))) return { do: "remember", what: text.replace(/^[\s\S]*?\bremember\s+(?:that\s+)?/i, "").trim() };
  const task = findTask(s);
  if (task) return { do: "task", task: task.id };
  // One thing with a short name. "open firefox and find me a flight" needs a model.
  if ((m = /^(?:open|launch|start|open up|bring up|go to)(?: the| my)? (.+?)(?: app| application| website)?$/.exec(s)) && m[1]!.split(" ").length <= 3 && !/\b(?:and|then|file|folder|document|email|tab|window|with|in|on|a|new)\b/.test(m[1]!)) return { do: "open", what: m[1]! };
  return undefined;
}

/** Sites people call by name, for "open YouTube" when no app has that name. */
export const SITES: Record<string, string> = {
  youtube: "https://www.youtube.com", gmail: "https://mail.google.com", google: "https://www.google.com", "google maps": "https://maps.google.com", maps: "https://maps.google.com", "google drive": "https://drive.google.com",
  "google calendar": "https://calendar.google.com", github: "https://github.com", wikipedia: "https://www.wikipedia.org", reddit: "https://www.reddit.com", twitter: "https://x.com", x: "https://x.com", facebook: "https://www.facebook.com",
  instagram: "https://www.instagram.com", linkedin: "https://www.linkedin.com", whatsapp: "https://web.whatsapp.com", netflix: "https://www.netflix.com", amazon: "https://www.amazon.com", chatgpt: "https://chatgpt.com", claude: "https://claude.ai",
};

/** A length said aloud: "5 minutes", "1 hour and 30 minutes". */
export function sayLength(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const parts = [[Math.floor(total / 3600), "hour"], [Math.floor((total % 3600) / 60), "minute"], [total % 60, "second"]] as const;
  return parts.filter(([n]) => n > 0).slice(0, 2).map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`).join(" and ");
}
