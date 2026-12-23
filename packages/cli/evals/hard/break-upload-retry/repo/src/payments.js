/** Take money from a card. `cents` is the amount, `order` is shown on the customer's statement. */
export async function charge(client, base, { card, cents, currency, order }) {
  if (!Number.isInteger(cents) || cents <= 0) throw new Error(`${cents} is not an amount in cents`);
  const { id, status } = await client.json("POST", `${base}/charges`, { card, amount: cents, currency, description: `Order ${order}` });
  return { id, paid: status === "succeeded" };
}

/** Give back a payment, all of it or `cents` of it. */
export async function refund(client, base, { charge, cents }) {
  const { id } = await client.json("POST", `${base}/charges/${charge}/refunds`, cents === undefined ? {} : { amount: cents });
  return { id };
}
