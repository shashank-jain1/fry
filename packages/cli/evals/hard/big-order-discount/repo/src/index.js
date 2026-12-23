import { createOrders } from "./orders.js";
import { quote } from "./quote.js";
import { receipt } from "./receipt.js";
import { refund } from "./refund.js";

export function createShop({ coupons = {} } = {}) {
  const orders = createOrders();
  return {
    quote: (cart) => quote(cart, coupons),
    order: (cart) => orders.add(cart, quote(cart, coupons)),
    receipt: (id) => receipt(orders.get(id)),
    refund: (id, indexes) => refund(orders.get(id), indexes),
  };
}
