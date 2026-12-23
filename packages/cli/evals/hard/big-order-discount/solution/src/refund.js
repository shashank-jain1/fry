/** Cents for the items at these places of the order. */
export function refund(order, indexes) {
  const items = indexes.map((i) => order.items[i]);
  const sum = (list) => list.reduce((n, i) => n + i.cents * i.quantity, 0);
  const goods = sum(items.filter((i) => !i.giftCard));
  const share = order.goods ? goods / order.goods : 0;
  return goods - Math.round((order.couponDiscount + order.largeOrderDiscount) * share) + sum(items.filter((i) => i.giftCard));
}
