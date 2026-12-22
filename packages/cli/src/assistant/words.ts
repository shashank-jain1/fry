import { normalizeSpeech } from "@fry/live";

/** What a sentence wants: something done, or something told. It decides whether Fry says anything. */

const POLITE = /^(?:(?:please|now|then|and|so|okay|ok|just|also|hey) )+/;
const DO =
  /^(?:(?:can|could|would|will) you (?:please |just )?|i (?:want|need|would like) you to |i'd like you to |go ahead and |let's )?(?:open|close|launch|start|stop|quit|play|pause|resume|skip|turn|set|put|make|create|write|type|move|copy|rename|delete|remove|send|reply|forward|email|message|call|schedule|book|add|save|download|upload|install|update|switch|change|show|hide|minimi[sz]e|maximi[sz]e|scroll|click|press|select|search|google|go|bring|take|lock|unlock|mute|unmute|enable|disable|connect|disconnect|remind|cancel|clear|empty|zoom|refresh|reload|paste|cut|undo|redo|fill|run|build|fix|clean|sort|organi[sz]e|mark|post|share|print|export|convert|increase|decrease|raise|lower|continue|finish|sign|log|arrange|resize|drag|find|buy|order|remember|forget|tidy|draft|edit|replace|insert|attach|archive|join|leave|record|dial|text)\b/;
const TELL =
  /^(?:what|what's|whats|who|who's|when|when's|where|where's|which|why|how|how's|is|are|am|was|were|do|does|did|have|has|had|should|shall|may|will it|will there|tell me|explain|read|describe|summari[sz]e|count|compare|translate|say|talk|give me|any|(?:can|could|would) you (?:tell|explain|read|describe|summari[sz]e|count|compare|translate|say|give me)|(?:can|could) i|do you|are you|find out|check (?:if|whether|what|when|how)|look up)\b/;

const plain = (text: string) => normalizeSpeech(text).replace(POLITE, "");

/** "Open Spotify", "can you turn it down?": done is all the answer it needs. */
export function isCommand(text: string): boolean {
  const s = plain(text);
  return DO.test(s) && !TELL.test(s) && !/\band (?:tell|read|explain|let me know|say|summari[sz]e)\b/.test(s);
}

/** "What's on my calendar?", "read me the last mail": it wants to hear something. */
export function asksSomething(text: string): boolean {
  const s = plain(text);
  return TELL.test(s) || /\band (?:tell|read|explain|let me know|say|summari[sz]e)\b/.test(s) || (/\?\s*$/.test(text) && !DO.test(s));
}

const TROUBLE = /\b(can ?not|can't|couldn't|could not|unable|didn't|did not|doesn't|does not|don't|isn't|is not|wasn't|not (?:found|there|open|installed|able|possible|allowed|signed)|no such|nothing|failed|failure|error|problem|sorry|unfortunately|blocked|denied|declined|refused|instead|only (?:some|part|one|two|half)|except|needs? (?:you|your|a|to)|warning|careful|already)\b/i;

/** Whether what the model wrote after doing it must be heard: a question, or something that went wrong or otherwise. */
export function worthSaying(reply: string): boolean {
  return /\?/.test(reply) || TROUBLE.test(reply);
}

/** A question that can wait: "Later: Should I also ...?" as the last line of a reply. */
export function takeLater(reply: string): { reply: string; later?: string } {
  const m = /(?:^|\n)\s*Later:\s*(.+?)\s*$/i.exec(reply);
  return m ? { reply: reply.slice(0, m.index).trim(), later: m[1]! } : { reply };
}
