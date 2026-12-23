export function createStats(db) {
  return {
    overview: () => ({
      customers: [...db.customers.values()].filter((c) => !c.deleted).length,
      notes: db.notes.size,
      orders: db.orders.size,
      turnover: [...db.orders.values()].reduce((sum, o) => sum + (o.paid ? o.cents : 0), 0),
    }),
    /** How many customers have each tag. */
    tags() {
      const out = {};
      for (const { tags } of db.customers.values()) for (const tag of tags) out[tag] = (out[tag] ?? 0) + 1;
      return out;
    },
  };
}
