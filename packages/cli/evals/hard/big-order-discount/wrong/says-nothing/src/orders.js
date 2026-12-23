export function createOrders() {
  const orders = new Map();
  return {
    /** Keeps the prices of the day: later changes of prices and coupons are not for this order. */
    add(cart, price) {
      const { goods, giftCards, couponDiscount, largeOrderDiscount, shipping, total } = price;
      const order = { id: orders.size + 1, items: structuredClone(cart.items), coupon: cart.coupon, goods, giftCards, couponDiscount, largeOrderDiscount, shipping, total };
      orders.set(order.id, order);
      return structuredClone(order);
    },
    get(id) {
      if (!orders.has(id)) throw new Error(`there is no order ${id}`);
      return orders.get(id);
    },
  };
}
