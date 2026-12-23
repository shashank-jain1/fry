const DAY = 24 * 60 * 60 * 1000;

export function createMailings(db, now) {
  return {
    /** The addresses that get the newsletter. */
    newsletter: () => [...db.customers.values()].filter((c) => c.newsletter).map((c) => c.email),
    /** One reminder for each order that is unpaid after two weeks. Whom we do not have an address for gets none. */
    reminders: () =>
      [...db.orders.values()]
        .filter((o) => !o.paid && now() - o.createdAt >= 14 * DAY && db.customers.has(o.customerId))
        .map((o) => ({ to: db.customers.get(o.customerId).email, orderId: o.id, cents: o.cents })),
  };
}
