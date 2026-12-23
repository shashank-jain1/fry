import { normalizeSpeech } from "./speech.js";

/** What a sentence wants: something done, or something told. It decides whether Fry says anything. */

const POLITE = /^(?:(?:please|now|then|and|so|okay|ok|just|also|hey) )+/;
const DO =
  /^(?:(?:can|could|would|will) you (?:please |just )?|i (?:want|need|would like) you to |i'd like you to |go ahead and |let's )?(?:open|close|launch|start|stop|quit|play|pause|resume|skip|turn|set|put|make|create|write|type|move|copy|rename|delete|remove|send|reply|forward|email|message|call|schedule|book|add|save|download|upload|install|update|switch|change|show|hide|minimi[sz]e|maximi[sz]e|scroll|click|press|select|search|google|go|bring|take|lock|unlock|mute|unmute|enable|disable|connect|disconnect|remind|cancel|clear|empty|zoom|refresh|reload|paste|cut|undo|redo|fill|run|build|fix|clean|sort|organi[sz]e|mark|post|share|print|export|convert|increase|decrease|raise|lower|continue|finish|sign|log|arrange|resize|drag|find|buy|order|remember|forget|tidy|draft|edit|replace|insert|attach|archive|join|leave|record|dial|text)\b/;
const TELL =
  /^(?:what|what's|whats|who|who's|when|when's|where|where's|which|why|how|how's|is|are|am|was|were|do|does|did|have|has|had|should|shall|may|will it|will there|tell me|explain|read|describe|summari[sz]e|count|compare|translate|say|talk|give me|any|(?:can|could|would) you (?:tell|explain|read|describe|summari[sz]e|count|compare|translate|say|give me)|(?:can|could) i|do you|are you|find out|check (?:if|whether|what|when|how)|look up)\b/;

const plain = (text) => normalizeSpeech(text).replace(POLITE, "");

/** "Open Spotify", "can you turn it down?": done is all the answer it needs. */
export function isCommand(text) {
  const s = plain(text);
  return DO.test(s) && !TELL.test(s) && !/\band (?:tell|read|explain|let me know|say|summari[sz]e)\b/.test(s);
}

/** "What's on my calendar?", "read me the last mail": it wants to hear something. */
export function asksSomething(text) {
  const s = plain(text);
  return TELL.test(s) || /\band (?:tell|read|explain|let me know|say|summari[sz]e)\b/.test(s) || (/\?\s*$/.test(text) && !DO.test(s));
}
