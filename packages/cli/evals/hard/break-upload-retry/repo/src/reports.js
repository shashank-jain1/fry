/** The payments of one day ("2026-03-01"), over all pages. */
export async function paymentsOf(client, base, day) {
  const all = [];
  for (let page = 1; page; ) {
    const { items, next } = await client.json("GET", `${base}/charges?day=${day}&page=${page}`);
    all.push(...items);
    page = next;
  }
  return all;
}
