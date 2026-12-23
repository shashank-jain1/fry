/** A rough token count: about four characters per token, which is close enough for thresholds. */
export function estimateTextTokens(text) {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message) {
  const overhead = 4;
  if (message.role === "user") return overhead + estimateTextTokens(message.text);
  if (message.role === "tool") return overhead + estimateTextTokens(message.content);
  let n = overhead;
  for (const part of message.parts) {
    n += part.type === "toolCall" ? estimateTextTokens(part.name) + estimateTextTokens(JSON.stringify(part.args)) + 8 : estimateTextTokens(part.text);
  }
  return n;
}

export function estimateConversationTokens(messages) {
  let n = 0;
  for (const m of messages) n += estimateMessageTokens(m);
  return n;
}
