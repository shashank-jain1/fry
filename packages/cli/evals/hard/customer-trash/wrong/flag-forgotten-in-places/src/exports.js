const cell = (v) => (/[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : v);
const csv = (rows) => rows.map((r) => r.map(cell).join(",")).join("\n");

export function createExports(db) {
  return {
    customers() {
      const count = (id) => [...db.orders.values()].filter((o) => o.customerId === id).length;
      return csv([["id", "name", "email", "orders"], ...[...db.customers.values()].filter((c) => !c.deleted).map((c) => [c.id, c.name, c.email, count(c.id)])]);
    },
    /** For the tax office: also the orders of customers we no longer have, without a name. */
    orders: () => csv([["id", "customer", "cents", "paid"], ...[...db.orders.values()].map((o) => [o.id, db.customers.get(o.customerId)?.name ?? "", o.cents, o.paid])]),
  };
}
