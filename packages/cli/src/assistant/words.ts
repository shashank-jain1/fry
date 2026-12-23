import { beginsAsQuestion, language, normalizeSpeech } from "@fry/live";

/** What a sentence wants: something done, or something told. It decides whether Fry says anything. */

const POLITE = /^(?:(?:please|now|then|and|so|okay|ok|just|also|hey) )+/;
const DO =
  /^(?:(?:can|could|would|will) you (?:please |just )?|i (?:want|need|would like) you to |i'd like you to |go ahead and |let's )?(?:open|close|launch|start|stop|quit|play|pause|resume|skip|turn|set|put|make|create|prepare|write|type|move|copy|rename|delete|remove|send|reply|forward|email|message|call|schedule|book|add|save|download|upload|install|update|switch|change|show|hide|minimi[sz]e|maximi[sz]e|scroll|click|press|select|search|google|go|bring|take|lock|unlock|mute|unmute|enable|disable|connect|disconnect|remind|cancel|clear|empty|zoom|refresh|reload|paste|cut|undo|redo|fill|run|build|fix|clean|sort|organi[sz]e|mark|post|share|print|export|convert|increase|decrease|raise|lower|continue|finish|sign|log|arrange|resize|drag|find|buy|order|remember|forget|tidy|draft|edit|replace|insert|attach|archive|join|leave|record|dial|text)\b/;
const TELL =
  /^(?:what|what's|whats|who|who's|when|when's|where|where's|which|why|how|how's|is|are|am|was|were|do|does|did|have|has|had|should|shall|may|will it|will there|tell me|explain|read|describe|summari[sz]e|count|compare|translate|say|talk|give me|any|(?:can|could|would) you (?:tell|explain|read|describe|summari[sz]e|count|compare|translate|say|give me)|(?:can|could) i|do you|are you|find out|check (?:if|whether|what|when|how)|look up)\b/;

const plain = (text: string) => normalizeSpeech(text).replace(POLITE, "");

/** "Open Spotify", "can you turn it down?": done is all the answer it needs. */
export function isCommand(text: string): boolean {
  // In other languages a question is known, and the rest is something to do.
  if (language() && !DO.test(plain(text))) return !asksSomething(text) && normalizeSpeech(text).includes(" ");
  const s = plain(text);
  return DO.test(s) && !TELL.test(s) && !/\band (?:tell|read|explain|let me know|say|summari[sz]e)\b/.test(s);
}

/** "What's on my calendar?", "read me the last mail": it wants to hear something. */
export function asksSomething(text: string): boolean {
  if (language() && (/\?\s*$/.test(text) || beginsAsQuestion(normalizeSpeech(text)))) return true;
  const s = plain(text);
  return TELL.test(s) || /\band (?:tell|read|explain|let me know|say|summari[sz]e)\b/.test(s) || (/\?\s*$/.test(text) && !DO.test(s));
}

const TROUBLE = /\b(can ?not|can't|couldn't|could not|unable|didn't|did not|doesn't|does not|don't|isn't|is not|wasn't|not (?:found|there|open|installed|able|possible|allowed|signed)|no such|nothing|failed|failure|error|problem|sorry|unfortunately|blocked|denied|declined|refused|instead|only (?:some|part|one|two|half)|except|needs? (?:you|your|a|to)|warning|careful|already)\b/i;

/** Whether what the model wrote after doing it must be heard: a question, or something that went wrong or otherwise. */
export function worthSaying(reply: string): boolean {
  // What went wrong has other words there: only a word or two is certainly nothing.
  return /\?/.test(reply) || TROUBLE.test(reply) || (language() !== undefined && reply.length > 40);
}

/** A question that can wait: "Later: Should I also ...?" as the last line of a reply. */
export function takeLater(reply: string): { reply: string; later?: string } {
  const m = /(?:^|\n)\s*Later:\s*(.+?)\s*$/i.exec(reply);
  return m ? { reply: reply.slice(0, m.index).trim(), later: m[1]! } : { reply };
}

const ASKS = /^(?:(?:please|can you|could you|would you|hey|so|okay|ok) )*(?:what|what's|whats|why|how|who|where|when|which|is|are|does|do|did|should|explain|read|summari[sz]e|translate|describe|tell me|help me|look at|check)\b/i;
const SHOWN = /\b(?:this|that|these|those)(?: \w+){0,2} (?:error|message|warning|window|page|dialog|document|e-?mail|mail|letter|table|chart|picture|form|button|text|screen|app|setting|code|notification)s?\b|\b(?:this|that|it) (?:mean|say)s?\b|\b(?:on|at) (?:my|the|this) screen\b|\b(?:explain|read|summari[sz]e|translate|describe|look at|check) (?:this|that)\b|\bwhat(?:'s| is| am i) (?:this|looking at)\b/i;

/** A question about what is on the screen now: "what does this error mean?" (Phase 16 §2). */
export function asksOfScreen(text: string): boolean {
  return ASKS.test(text.trim()) && SHOWN.test(text);
}
