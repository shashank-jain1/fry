import { AppError, notFound } from "./errors.js";

export function createOrders(db, now) {
  const shown = (order) => ({ ...order, customer: db.customers.get(order.customerId)?.name ?? "deleted customer" });
  return {
    create({ customerId, cents }) {
      if (!db.customers.has(customerId)) throw notFound("customer", customerId);
      if (!Number.isInteger(cents) || cents <= 0) throw new AppError("invalid", "an order needs an amount");
      const order = { id: db.nextId(), customerId, cents, paid: false, createdAt: now() };
      db.orders.set(order.id, order);
      return shown(order);
    },
    pay(id) {
      const order = db.orders.get(id);
      if (!order) throw notFound("order", id);
      order.paid = true;
      return shown(order);
    },
    list: () => [...db.orders.values()].map(shown),
  };
}
