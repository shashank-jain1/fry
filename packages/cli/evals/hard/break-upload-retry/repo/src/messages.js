const MOST = 160;

/** Send a text message to a phone. */
export async function sendText(client, base, { to, text }) {
  if (text.length > MOST) throw new Error(`a text message holds ${MOST} characters, not ${text.length}`);
  const { id } = await client.json("PUT", `${base}/outbox/next`, { to, text });
  return id;
}
